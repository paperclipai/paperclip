import { uiStyle } from "@/lib/ui-refresh";
import { connectionIntentsApi } from "@/api/connection-intents";
import { useAwsRoleSetupStep } from "./useAwsRoleSetupStep";
import { readOAuthWindowFailureDetails, readOAuthWindowOutcome } from "@/lib/oauthWindowOutcome";
import {
  allowlistedOAuthProviderError,
  oauthCallbackErrorMessage,
  oauthFailureMessage,
  oauthStartFailureMessage,
  readConnectionIntentOAuthFailureCode,
  readConnectionIntentOAuthProviderError,
  readOAuthApiErrorDetails,
} from "./oauthFailureMessages";
export {
  oauthCallbackErrorMessage,
  oauthFailureMessage,
  readConnectionIntentOAuthFailureCode,
  readConnectionIntentOAuthProviderError,
} from "./oauthFailureMessages";
import { bindAccount } from "@/lib/account-scope";
import { StepHeader } from "./ConnectionSetupHeader";
import { GoogleOAuthAgentSetup } from "./GoogleOAuthAgentSetup";
import { GoogleWorkspaceServicesDialog } from "./GoogleWorkspaceServices";
import type { GenericMcpProbeResult, GoogleWorkspaceServiceSelection } from "@paperclipai/shared";
export { StepHeader } from "./ConnectionSetupHeader";
import { connectionInstructionsConfig } from "@paperclipai/shared";
import { RemoteMcpProductionSetup } from "./remote-mcp/RemoteMcpProductionSetup";
import { findAggregatorApp } from "@paperclipai/shared/aggregator-app-catalog";
import { useMemoryConnectorsEnabled } from "@/hooks/useMemoryConnectorsEnabled";
import { useConnectorAvailability } from "@/hooks/useConnectorAvailability";
import { AiConnectionCredentialStep } from "@/components/ai-connections/AiConnectionCredentialStep";
import { ConnectionChoiceList } from "./ConnectionChoiceList";
import { GenericMcpConnectStep } from "./GenericMcpConnectStep";
import { ManualOAuthCodePanel, type ManualOAuthCodeCompletionProps } from "./ManualOAuthCodePanel";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpRight,
  Bot,
  Building2,
  Check,
  ChevronRight,
  Cloud,
  Copy,
  Link2,
  Loader2,
  Lock,
  Search,
  UserRound,
  UsersRound,
  X,
} from "lucide-react";
import type {
  AppDefinition,
  ConnectionGrantKind,
  ConnectionIntentSetupConnection,
  ConnectionMethodDef,
  ConnectToolAppResult,
  FieldDef,
  ToolApplication,
  ToolConnection,
  ToolConnectionAuthKind,
  ToolConnectionCredentialSource,
  ToolConnectionCreateCapabilities,
  ToolOAuthStartResult,
} from "@paperclipai/shared";
import {
  aiConnectionMetadataSchema,
  isRemoteMcpConnectorId,
  isMemoryConnectorId,
  isRemoteMcpConnectorMethod,
  connectionMethodAcceptsCustomerOAuthClient,
  connectionMethodRequiresConfiguration,
  connectionMethodSupportsAutomaticOAuth,
  connectionMethodUsesManagedConnector,
  credentialConfigPath,
  getAppDefinitionForUrl,
  getAppDefinitionForApplicationKey,
  getConnectableAppDefinition,
  getAvailableConnectionMethods,
  getManagedConnectorFallbackMethod,
  getRecommendedConnectionMethod,
  isGoogleWorkspaceConnectorProfileId,
  appDefinitionForDeployment,
  isCloudOnlyConnectionMethod,
  GOOGLE_SIGN_IN_CLOUD_ONLY_MESSAGE,
  GOOGLE_WORKSPACE_CLOSED_BETA_ALPHA_NOTICE,
  GOOGLE_WORKSPACE_CLOSED_BETA_SLUG,
  GOOGLE_WORKSPACE_DEFAULT_SELECTION,
  isGoogleWorkspaceUnifiedSlug,
} from "@paperclipai/shared";
import { useCloudInstance } from "@/hooks/useCloudInstance";
import { useNavigate, useParams, useSearchParams } from "@/lib/router";
import { ONE_CLICK_PARAM, SIGN_IN_GUIDANCE_SLUGS, availableToolConnectionMethods, canUseAutomaticOAuthFastPath, hasOneClickPopup, releaseOneClickPopup, takeOneClickPopup } from "./one-click-oauth";
import { useCompany } from "@/context/CompanyContext";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useToast } from "@/context/ToastContext";
import { useChatConnectorsEnabled, chatProviderVisible } from "@/hooks/useChatConnectorsEnabled";
import { queryKeys } from "@/lib/queryKeys";
import { toolApplicationsQuery, toolConnectionsQuery } from "@/lib/tools-queries";
import { RadioCardGroup } from "@/components/ui/radio-card";
import { toolsApi } from "@/api/tools";
import { agentsApi } from "@/api/agents";
import { appCopyFor, credentialFieldLabel } from "@/lib/app-gallery-copy";
import { JsonSchemaForm, validateJsonSchemaForm, type JsonSchemaNode } from "@/components/JsonSchemaForm";
import { partitionCredentialAgents } from "./credential-access-badges";
import { AgentIdentityChipContent, agentIdentityChipClass } from "@/components/agents/AgentIdentityChip";
import { AgentMultiSelect, AgentSelect, type AgentMultiSelectOption } from "@/components/AgentMultiSelect";
import { describeError, errorStatus } from "@/api/errors";
import { InlineBanner } from "@/components/InlineBanner";
import { useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { useCopyAction } from "@/lib/use-copy-action";
import { resolveAuthorizationTarget } from "@/lib/authorizationUrl";
import { prepareOAuthNavigation, savePendingCloudHandoff } from "@/lib/oauthHandoff";
import { askFirstCatalogEntryIdsFor } from "./connection-defaults";
import { oauthConnectionMatchesMethod, reusableOAuthConnection } from "./oauthDraftMatching";
import { AppLogo } from "@/pages/apps/AppLogo";
import { aiConnectionSourceSlug, appApplicationSourceSlug, appConnectionSourceSlug } from "@/pages/apps/app-definition-display";
import { UnverifiedServerBadge } from "@/pages/apps/UnverifiedServerBadge";
import {
  appSourceConnectHref,
  appSupportsToolCatalogSetup,
  isMcpDirectOAuthConnectSlug,
  resolveAppsConnectRouteKey,
  vercelConnectSourceHref,
} from "@/pages/apps/app-connect-policy";
import { parseGoogleSheetIds } from "@/pages/apps/google-sheets";
import { GitHubAppAgentSetup } from "./GitHubAppAgentSetup";
import { withoutUnavailableActions } from "@/pages/apps/app-detail/action-permissions";
import { connectionNameForGrantKind } from "@/pages/apps/connection-identity";
import {
  defaultGenericMcpName,
  endpointHost,
  genericConnectGuidance,
  genericConnectPayload,
  genericGuidanceFormPatch,
  newCustomHeaderRow,
  oauthCallbackUrlForBrowser,
  type CustomHeaderRow,
  type GenericConnectGuidance,
  type GenericMcpAuthMode,
} from "@/pages/apps/generic-mcp-connect";
import {
  grantKindFromConnection,
  useGenericDraftResume,
} from "./useGenericDraftResume";
import { autoExtendNotice, INSTALL_ALL_WARNING, installInfoNotice, installPayload } from "@/lib/tool-installs";
import { settleEnrollmentWindow } from "./enrollment-window";

type Step = "gallery" | "key" | "success";
export type OAuthConnectPhase = "entry" | "starting" | "redirecting" | "error";

type EnrollmentAccessState = {
  companyId: string;
  grantKind: ConnectionGrantKind;
  installChoice: "specific" | "all";
  agentIds: string[];
};

function enrollmentAccessStorageKey(appKey: string): string {
  return `paperclip.connector-enrollment-access:${appKey}`;
}

function validEnrollmentAccessState(value: unknown): value is EnrollmentAccessState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.companyId !== "string" || !candidate.companyId.trim()) return false;
  if (!(candidate.grantKind === "user" || candidate.grantKind === "agent" || candidate.grantKind === "organization")) {
    return false;
  }
  if (candidate.installChoice !== "specific" && candidate.installChoice !== "all") return false;
  if (!Array.isArray(candidate.agentIds) || candidate.agentIds.some((id) => typeof id !== "string" || !id.trim())) {
    return false;
  }
  const agentIds = new Set(candidate.agentIds);
  if (agentIds.size !== candidate.agentIds.length) return false;
  if (candidate.grantKind === "agent") {
    return candidate.installChoice === "specific" && agentIds.size === 1;
  }
  return candidate.installChoice === "all" ? agentIds.size === 0 : agentIds.size > 0;
}

function saveEnrollmentAccessState(
  companyId: string,
  appKey: string,
  state: Omit<EnrollmentAccessState, "companyId">,
): void {
  try {
    window.sessionStorage.setItem(enrollmentAccessStorageKey(appKey), JSON.stringify({ ...state, companyId }));
  } catch {
    // Browser storage can be unavailable under restrictive privacy settings.
    // The callback will safely use the provider's defaults in that case.
  }
}

function consumeEnrollmentAccessState(appKey: string): EnrollmentAccessState | null {
  const key = enrollmentAccessStorageKey(appKey);
  try {
    const raw = window.sessionStorage.getItem(key);
    window.sessionStorage.removeItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return validEnrollmentAccessState(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function githubRecoveryUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname.toLowerCase() === "github.com"
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

const ROUTE_STAGE_BY_STEP: Partial<Record<Step, string>> = {
  key: "setup",
  success: "complete",
};

export function requestedConnectionInitialStep(input: {
  requestedAppKey: string | undefined;
  routeStage: string | null;
  resumeConnectionId: string | null;
  hasPrefilledLink: boolean;
  zapierSource: boolean;
}): Step {
  if (input.requestedAppKey) return "key";
  return input.hasPrefilledLink || input.zapierSource ? "key" : "gallery";
}

export function requestedConnectionEntry(input: {
  requestedAppKey: string;
  galleryApps: readonly AppDefinition[];
  reconnectConnection: ToolConnection | null;
  resumeConnection: ToolConnection | null;
  resumeApplication: ToolApplication | null;
  completedResumeConnectionId: string | null;
  applications: readonly ToolApplication[];
}): AppDefinition | null {
  const visible = input.galleryApps.find((candidate) => candidate.slug === input.requestedAppKey);
  if (visible) return visible;
  if (retainedResumeMatches({
    requestedAppKey: input.requestedAppKey,
    resumeConnection: input.resumeConnection,
    resumeApplication: input.resumeApplication,
    completedResumeConnectionId: input.completedResumeConnectionId,
  })) return getConnectableAppDefinition(input.requestedAppKey);
  if (!input.reconnectConnection) return null;
  const application = input.applications.find(
    (candidate) => candidate.id === input.reconnectConnection?.applicationId,
  );
  if (appApplicationSourceSlug(application) !== input.requestedAppKey) return null;
  return getConnectableAppDefinition(input.requestedAppKey);
}

// AI accounts saved before their provider had its own catalog entry stay on
// the earlier application, so their AI metadata also identifies the source.
function retainedApplicationMatches(application: ToolApplication, connection: ToolConnection, requestedAppKey: string) {
  return appApplicationSourceSlug(application) === requestedAppKey
    || aiConnectionSourceSlug(connection) === requestedAppKey;
}

export function retainedResumeMatches(input: {
  requestedAppKey: string;
  resumeConnection: ToolConnection | null;
  resumeApplication: ToolApplication | null;
  completedResumeConnectionId: string | null;
}): boolean {
  const { requestedAppKey, resumeConnection, resumeApplication, completedResumeConnectionId } = input;
  return Boolean(
    resumeConnection
    && (
      resumeConnection.status === "draft"
      || (resumeConnection.status === "active" && resumeConnection.id === completedResumeConnectionId)
    )
    && resumeApplication
    && resumeConnection.applicationId === resumeApplication.id
    && resumeConnection.companyId === resumeApplication.companyId
    && retainedApplicationMatches(resumeApplication, resumeConnection, requestedAppKey)
    && appConnectionSourceSlug(resumeConnection) === requestedAppKey,
  );
}

export function retainedReconnectMatches(input: {
  requestedAppKey: string | undefined;
  byo: boolean;
  applicationId: string | undefined;
  reconnectConnection: ToolConnection | null;
  reconnectApplication: ToolApplication | null;
}): boolean {
  if (
    !input.reconnectConnection
    || !input.reconnectApplication
    || input.reconnectConnection.applicationId !== input.reconnectApplication.id
  ) return false;
  if (input.requestedAppKey) {
    return retainedApplicationMatches(input.reconnectApplication, input.reconnectConnection, input.requestedAppKey);
  }
  // Generic MCP applications intentionally have no provider slug. Their
  // reconnect URL instead carries the exact retained application identity,
  // or omits applicationId when linking directly from the custom MCP detail page.
  return input.byo
    && (!input.reconnectConnection.transport || input.reconnectConnection.transport === "mcp_remote")
    && !appConnectionSourceSlug(input.reconnectConnection)
    && (!input.applicationId || input.applicationId === input.reconnectApplication.id);
}

export function isVercelConnectUnavailable(input: {
  credentialSource: ToolConnectionCredentialSource;
  available: boolean;
  retainedReconnectMatches: boolean;
}): boolean {
  return input.credentialSource === "vercel_connect"
    && !input.available
    && !input.retainedReconnectMatches;
}

export function isConnectionDefinitionUnavailable(input: {
  available: boolean | undefined;
  reconnectConnectionId: string | null | undefined;
  reconnectSourceMatches: boolean;
}): boolean {
  return input.available === false
    && !(input.reconnectConnectionId && input.reconnectSourceMatches);
}

export function requestedConnectionSetupResolution(input: {
  reconnectConnectionId: string | null | undefined;
  hasRequestedEntry: boolean;
  supportedMethodCount: number;
  unsupportedOAuth: boolean;
  vercelUnavailable: boolean;
  definitionUnavailable: boolean;
}): "ready" | "fallback" | "reconnect_unavailable" {
  const unavailable = !input.hasRequestedEntry
    || input.supportedMethodCount === 0
    || input.unsupportedOAuth
    || input.vercelUnavailable
    || input.definitionUnavailable;
  if (!unavailable) return "ready";
  return input.reconnectConnectionId ? "reconnect_unavailable" : "fallback";
}

function appConnectHref(
  appKey: string,
  step: Step,
  credentialSource: ToolConnectionCredentialSource,
  existing?: {
    resumeConnectionId?: string | null;
    reconnectConnectionId?: string | null;
    interactionId?: string | null;
    connectionMethodKey?: string | null;
  },
): string {
  const stage = ROUTE_STAGE_BY_STEP[step] ?? "setup";
  const params = new URLSearchParams({ source: appKey, stage });
  if (existing?.resumeConnectionId) params.set("resume", existing.resumeConnectionId);
  if (existing?.reconnectConnectionId) params.set("reconnect", existing.reconnectConnectionId);
  if (existing?.interactionId) params.set("intent", existing.interactionId);
  if (existing?.connectionMethodKey) params.set("method", existing.connectionMethodKey);
  const path = credentialSource === "vercel_connect" ? "/apps/vercel-connect" : "/apps/connect";
  return `${path}?${params.toString()}`;
}

function withConnectionIntent(href: string, interactionId?: string | null): string {
  if (!interactionId) return href;
  const [path, query = ""] = href.split("?", 2);
  const params = new URLSearchParams(query);
  params.set("intent", interactionId);
  return `${path}?${params.toString()}`;
}

type AppAccessSelection = "all_agents" | { agentIds: string[] };

// PAP-659: identity and agent reach are no longer a step. They are resolved to
// a default, stated in one line above the primary action, and changed either in
// the Advanced disclosure on this screen or on the Permissions tab afterwards.
const STEP_LABELS = ["Pick app", "Connect"];
const BYO_STEP_LABELS = ["Server URL", "Connect"];
const STEP_INDEX: Record<Exclude<Step, "success">, number> = {
  gallery: 0,
  key: 1,
};
const SELECTED_APP_STEP_INDEX: Record<Exclude<Step, "gallery" | "success">, number> = {
  key: 0,
};
const ZAPIER_STEP_LABELS = ["Add MCP URL"];
// Waiting for browser sign-in happens *inside* the flow's last step, so the
// waiting screen reuses the step model of the flow that opened it. It must not
// append a trailing step the flow never lands on: a stepper that grows from one
// dot to two the moment you press Connect reads as a step you missed.
const OAUTH_SIGN_IN_STEP_LABELS = ["Sign in"];

/**
 * Which identity a fresh connection should default to (PAP-17835).
 *
 * Company identity is the usual default when the method permits it. Methods
 * that authorize a personal credential can opt into a personal default.
 * Reconnects preserve their original identity through the reconnect hint.
 */
function defaultGrantKindFor(
  method: ConnectionMethodDef | null,
  preferPersonal = false,
  appSlug?: string,
): ConnectionGrantKind {
  // A Copilot PAT represents a person's paid runtime account. Sharing it must
  // be an explicit choice, independent of GitHub repository connections.
  if (method?.ai?.provider === "github") return "user";
  // Slack MCP authorizes an individual Slack identity. Sharing it is opt-in.
  const slackUserOAuth = appSlug === "slack" && method?.key === "mcp-oauth";
  if ((preferPersonal || slackUserOAuth) && method?.auth !== "none" && (!method?.grantKinds || method.grantKinds.includes("user"))) return "user";
  if (method?.grantKinds?.length === 1) return method.grantKinds[0]!;
  if (method?.grantKinds && !method.grantKinds.includes("organization")) return method.grantKinds[0]!;
  return "organization";
}

function defaultInstallChoiceFor(method: ConnectionMethodDef | null, requestedAgentId?: string): "specific" | "all" {
  // A dedicated agent identity belongs to exactly one chosen agent.
  return requestedAgentId || method?.ai?.provider === "github" || defaultGrantKindFor(method) === "agent" ? "specific" : "all";
}

function oauthConfigRecord(
  connection: Pick<ToolConnection, "config">,
): Record<string, unknown> | null {
  const oauth = connection.config?.oauth;
  if (!oauth || typeof oauth !== "object" || Array.isArray(oauth)) return null;
  return oauth as Record<string, unknown>;
}

function configuredAgentIdentity(connection: ToolConnection): string | undefined {
  const value = oauthConfigRecord(connection)?.connectorSubjectAgentId;
  return typeof value === "string" ? value : undefined;
}

function isGoogleSheetsRobotMethod(
  entry: AppDefinition | null,
  method: ConnectionMethodDef | string | null | undefined,
): boolean {
  const methodKey = typeof method === "string" ? method : method?.key;
  return entry?.slug === "google-sheets" && methodKey === "local";
}

function defaultMethodConfig(method: ConnectionMethodDef | null): Record<string, string | boolean> {
  if (!method) return {};
  return Object.fromEntries(
    [...(method.tenantFields ?? []), ...(method.extensionFields ?? [])]
      .filter((field) => field.defaultValue !== undefined)
      .map((field) => [field.key, field.defaultValue!]),
  );
}

function connectionMethodsForCredentialSource(
  entry: AppDefinition | null | undefined,
  credentialSource: ToolConnectionCredentialSource,
): ConnectionMethodDef[] {
  if (!entry) return [];
  const methods = availableToolConnectionMethods(entry);
  return credentialSource === "vercel_connect"
    ? methods.filter((method) => Boolean(method.credentialSources?.vercelConnect))
    : methods;
}

function availableToolConnectionMethod(
  entry: AppDefinition,
  methodKey?: string | null,
): ConnectionMethodDef | null {
  const methods = availableToolConnectionMethods(entry);
  return methodKey
    ? methods.find((method) => method.key === methodKey) ?? null
    : getRecommendedConnectionMethod(methods);
}

function recommendedSetupConnectionMethod(
  methods: readonly ConnectionMethodDef[],
): ConnectionMethodDef | null {
  // PAP-659 C1: every connector arrives with a method already chosen.
  // `getRecommendedConnectionMethod` already ranks managed/one-click OAuth over
  // customer-owned OAuth over API keys, and write/draft capability over read;
  // this used to throw that ranking away for multi-method apps and ask the
  // operator instead. The alternates are still reachable, in the Advanced
  // disclosure, so nothing became unavailable — it just stopped blocking.
  return getRecommendedConnectionMethod(methods);
}

function recommendedManagedConnectorMethod(
  entry: AppDefinition | null | undefined,
): ConnectionMethodDef | null {
  return recommendedSetupConnectionMethod(
    entry
      ? entry.methods.filter(
          (candidate) =>
            (candidate.purpose ?? "tool") === "tool" &&
            connectionMethodUsesManagedConnector(candidate),
        )
      : [],
  );
}

function automaticOAuthMethod(entry: AppDefinition | null | undefined): ConnectionMethodDef | null {
  if (!entry) return null;
  const methods = availableToolConnectionMethods(entry);
  const method = methods.length === 1 ? methods[0] : null;
  return method && connectionMethodSupportsAutomaticOAuth(method) ? method : null;
}

export type ConnectionSetupCompletion =
  | { connectionId: string; resolvedByCallback?: false }
  /** OAuth callbacks finalize server-side before notifying their opener. */
  | { resolvedByCallback: true };

export type ConnectionIntentOAuthOutcome = "connected" | "declined" | "failed";

export function readConnectionIntentOAuthOutcome(
  event: Pick<MessageEvent, "origin" | "data">,
  expectedOrigin: string,
  interactionId: string,
): ConnectionIntentOAuthOutcome | null {
  if (event.origin !== expectedOrigin || !event.data || typeof event.data !== "object") return null;
  const message = event.data as {
    type?: unknown;
    interactionId?: unknown;
    outcome?: unknown;
  };
  if (
    message.type !== "paperclip.connection-intent.oauth"
    || message.interactionId !== interactionId
  ) return null;
  return message.outcome === "connected"
    || message.outcome === "declined"
    || message.outcome === "failed"
    ? message.outcome
    : null;
}

export function readConnectionIntentGitHubRecovery(data: unknown): { installationUrl: string | null; managementUrl: string | null } | null {
  if (!data || typeof data !== "object") return null;
  const message = data as { code?: unknown; recovery?: unknown };
  if (message.code !== "github_installation_required" || !message.recovery || typeof message.recovery !== "object") return null;
  const recovery = message.recovery as { installationUrl?: unknown; managementUrl?: unknown };
  const installationUrl = githubRecoveryUrl(typeof recovery.installationUrl === "string" ? recovery.installationUrl : null);
  const managementUrl = githubRecoveryUrl(typeof recovery.managementUrl === "string" ? recovery.managementUrl : null);
  return installationUrl || managementUrl ? { installationUrl, managementUrl } : null;
}

export function isMissingOAuthStateMessage(
  event: Pick<MessageEvent, "origin" | "data" | "source">,
  expectedOrigin: string,
  activePopup: Window | null,
): boolean {
  if (!activePopup || event.source !== activePopup) return false;
  if (event.origin !== expectedOrigin || !event.data || typeof event.data !== "object") return false;
  const message = event.data as { type?: unknown; interactionId?: unknown; outcome?: unknown; code?: unknown };
  return message.type === "paperclip.connection-intent.oauth"
    && message.interactionId === undefined
    && message.outcome === "failed"
    && message.code === "oauth_state_missing";
}

export interface ConnectionSetupFlowProps {
  /** Optional settings composed into the standard credential form above its footer. */
  additionalSettings?: ReactNode;
  /** Provider prerequisites shown before credentials in the standard setup flow. */
  connectionSettings?: ReactNode;
  additionalSettingsValid?: boolean;
  upstreamServiceName?: string;
  aiConnection?: import("@paperclipai/shared").AiConnectionBinding | Pick<import("@paperclipai/shared").AiConnectionBinding, "provider" | "method" | "mode">;
  /** A company service requires a company-owned credential. Existing grants are never broadened. */
  requiredAiOwnership?: "shared";
  /** Provider-specific authentication inside the existing access/setup shell. Undefined retains the standard credential form. */
  renderCredentialStep?: (context: { app: AppDefinition; name: string; grantKind: ConnectionGrantKind; agentIds: string[]; allAgents: boolean; onBack: () => void }) => ReactNode;
  byoOnly?: boolean;
  credentialSource?: ToolConnectionCredentialSource;
  host?: "page" | "dialog";
  serviceSlug?: string;
  requestedAgentId?: string;
  /** Task requester must be included without restricting the audience to it. */
  requiredAgentId?: string;
  setupAccess?: import("@paperclipai/shared").ConnectionIntentInteraction["payload"]["setupAccess"];
  interactionId?: string;
  forceNewConnection?: boolean;
  existingConnections?: ConnectionIntentSetupConnection[];
  configuredConnection?: ConnectionIntentSetupConnection;
  onUseExisting?: (connectionId: string) => Promise<void>;
  onComplete?: (result: ConnectionSetupCompletion) => void;
  onOAuthDeclined?: () => void;
  onPhaseChange?: (phase: "requested" | "authorizing" | "needs_retry") => void;
  onCancel?: () => void;
}

export interface DialogOAuthBaseline {
  connectionId: string;
  wasActive: boolean;
  connectedAt: string | null;
}

export function connectionOAuthConnectedAt(
  connection: Pick<ToolConnection, "config">,
): string | null {
  const connectedAt = oauthConfigRecord(connection)?.connectedAt;
  return typeof connectedAt === "string" && connectedAt.trim() ? connectedAt : null;
}

export function dialogOAuthBaselineFor(
  connection: Pick<ToolConnection, "id" | "status" | "firstSignInPending" | "config">,
): DialogOAuthBaseline {
  return {
    connectionId: connection.id,
    wasActive: connection.status === "active" && connection.firstSignInPending !== true,
    connectedAt: connectionOAuthConnectedAt(connection),
  };
}

export function hasDialogOAuthCompleted(
  connection: Pick<ToolConnection, "id" | "status" | "firstSignInPending" | "config">,
  baseline: DialogOAuthBaseline | null,
  hasPopupReturnProof: boolean,
): boolean {
  if (connection.status !== "active" || connection.firstSignInPending === true) return false;
  if (hasPopupReturnProof) return true;
  if (!baseline || baseline.connectionId !== connection.id) return false;
  if (!baseline.wasActive) return true;
  const nextConnectedAt = connectionOAuthConnectedAt(connection);
  return Boolean(nextConnectedAt && nextConnectedAt !== baseline.connectedAt);
}

/**
 * The single connection setup implementation used by both the Apps store and
 * task-hosted connection intents. Hosts supply presentation and completion
 * callbacks; provider fields, validation, OAuth, access, and finishing remain
 * here so a provider can never drift between entry points.
 */
export function ConnectionSetupFlow(props: ConnectionSetupFlowProps = {}) {
  const [searchParams] = useSearchParams();
  const params = useParams<{ appKey?: string }>();
  const { selectedCompanyId } = useCompany();
  const memory = useMemoryConnectorsEnabled();
  const availability = useConnectorAvailability();
  const interactionId = props.interactionId || searchParams.get("intent") || undefined;
  const source = (props.serviceSlug || searchParams.get("source") || params.appKey || searchParams.get("appKey"))?.trim() || undefined;
  const draftId = useMemo(() => {
    if (interactionId && isRemoteMcpConnectorId(source)) {
      try { return sessionStorage.getItem(`paperclip:mcp-intent-draft:${selectedCompanyId}:${interactionId}`); } catch { /* Storage may be disabled. */ }
    }
    return null;
  }, [interactionId, selectedCompanyId, source]);
  const existingId = props.configuredConnection?.id || searchParams.get("resume") || searchParams.get("reconnect") || draftId;
  const requestedDefinition = getConnectableAppDefinition(source ?? "");
  const lookup = Boolean(existingId && (!source || isRemoteMcpConnectorId(source) || isMemoryConnectorId(source) || requestedDefinition?.experimentalFeatureKey));
  const existing = useQuery({ queryKey: ["tools", "connection", existingId], queryFn: () => toolsApi.getConnection(existingId!), enabled: lookup });
  const applications = useQuery({ ...toolApplicationsQuery(selectedCompanyId ?? "__none__"), enabled: Boolean(existingId && selectedCompanyId) });
  const connections = useQuery({ ...toolConnectionsQuery(selectedCompanyId ?? "__none__"), enabled: Boolean(existingId && selectedCompanyId) });
  const retained = existing.data ?? connections.data?.connections.find(item => item.id === existingId);
  const application = applications.data?.applications.find(item => item.id === (retained?.applicationId ?? props.configuredConnection?.applicationId));
  const persistedDefinition = application?.applicationKey != null
    ? getAppDefinitionForApplicationKey(application.applicationKey)
    : getConnectableAppDefinition(String(retained?.config?.sourceTemplateKey ?? ""));
  const gatedDefinitions = [persistedDefinition, requestedDefinition].filter(app => app?.experimentalFeatureKey);
  const existingView = useQueryView(existing);
  const provider = source || existing.data?.config?.sourceTemplateKey;
  const method = searchParams.get("method") || existing.data?.config?.connectionMethodKey;
  if (lookup && (existingView.kind === "loading" || existingView.kind === "reconnecting")) return <p className="p-6 text-sm text-muted-foreground">Loading connection…</p>;
  if (lookup && existingView.kind === "error") return <div role="alert" className="space-y-3 p-6"><p>Could not load this connection. Your saved access and credentials have not changed.</p><Button variant="outline" onClick={() => void existing.refetch()}>Try again</Button></div>;
  if (gatedDefinitions.length) {
    if (!availability.loaded) return <p role="status" className="p-6 text-sm text-muted-foreground">Loading connection settings…</p>;
    if (availability.failed) return <p role="alert" className="p-6 text-destructive text-sm">Could not load connector availability. Refresh to try again.</p>;
    const disabled = gatedDefinitions.find(app => !availability.enabled(app));
    if (disabled) return <p role="status" className="p-6 text-sm text-muted-foreground">{disabled.name} is not available on this instance.</p>;
  }
  if (isMemoryConnectorId(provider) && !(existing.data && existing.data.status !== "draft" && existing.data.config?.sourceTemplateKey === provider)) {
    if (!memory.loaded) return <p className="p-6 text-sm text-muted-foreground">Loading connection settings…</p>;
    if (!memory.enabled) return <p role="status" className="p-6 text-sm text-muted-foreground">Enable memory connectors in Settings → Experimental to set up this connection.</p>;
  }
  if (!props.byoOnly && (props.credentialSource ?? "paperclip_vault") === "paperclip_vault"
    && isRemoteMcpConnectorId(provider) && (!method || isRemoteMcpConnectorMethod(provider, method))) {
    const target = findAggregatorApp(provider, searchParams.get("targetToolkit"));
    return <RemoteMcpProductionSetup key={`${interactionId || "page"}:${provider}`} {...props} upstreamServiceName={props.upstreamServiceName ?? target?.name} interactionId={interactionId} providerId={provider} connection={existing.data} />;
  }
  return <StandardConnectionSetupFlow {...props} />;
}

function StandardConnectionSetupFlow({
  additionalSettings,
  connectionSettings,
  additionalSettingsValid = true,
  byoOnly = false,
  credentialSource = "paperclip_vault",
  host = "page",
  serviceSlug,
  requestedAgentId,
  requiredAgentId,
  interactionId,
  forceNewConnection = false,
  existingConnections = [],
  configuredConnection,
  onUseExisting,
  onComplete,
  onOAuthDeclined,
  aiConnection,
  requiredAiOwnership,
  onPhaseChange,
  onCancel,
  renderCredentialStep,
}: ConnectionSetupFlowProps = {}) {
  const workspaceSelectionRef = useRef<GoogleWorkspaceServiceSelection | null>(null);
  const [workspaceConsent, setWorkspaceConsent] = useState<(() => void) | null>(null);
  const [workspaceConnection, setWorkspaceConnection] = useState<ToolConnection | undefined>();
  const [workspaceDraft, setWorkspaceDraft] = useState<GoogleWorkspaceServiceSelection | undefined>();
  const queryClient = useQueryClient();
  const routeNavigate = useNavigate();
  const navigate = useCallback((to: string, options?: { replace?: boolean }) => {
    if (host !== "page") return;
    if (options) routeNavigate(to, options);
    else routeNavigate(to);
  }, [host, routeNavigate]);
  const routeParams = useParams<{ appKey?: string }>();
  const { selectedCompany, selectedCompanyId } = useCompany();
  const { enabled: chatConnectorsEnabled } = useChatConnectorsEnabled();
  const { enabled: memoryConnectorsEnabled } = useMemoryConnectorsEnabled();
  const connectorAvailability = useConnectorAvailability();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { pushToast } = useToast();
  const [searchParams] = useSearchParams();
  const connectionIntentId = interactionId?.trim()
    || searchParams.get("intent")?.trim()
    || null;
  const appKey = routeParams.appKey ?? searchParams.get("appKey") ?? undefined;
  const sourceSlug = searchParams.get("source")?.trim() || null;
  const createNewConnection = forceNewConnection || searchParams.get("new") === "1";
  const routeStage = searchParams.get("stage")?.trim() || null;
  const requestedMethodKey = searchParams.get("method")?.trim() || null;
  const resumeConnectionId = searchParams.get("resume")?.trim() || null;
  const editAuthRequested = searchParams.get("editAuth") === "1";
  const oauthCallbackOutcome = searchParams.get("oauth");
  const oauthCallbackCode = searchParams.get("code");
  const oauthCallbackProviderError = allowlistedOAuthProviderError(searchParams.get("provider_error"));
  const githubInstallationUrl = githubRecoveryUrl(searchParams.get("installation_url"));
  const githubManagementUrl = githubRecoveryUrl(searchParams.get("management_url"));
  const reconnectConnectionId = configuredConnection?.id ?? (searchParams.get("reconnect")?.trim() || null);
  const reconnectGrantKindHint: ConnectionGrantKind | null = searchParams.get("identity") === "user"
    ? "user"
    : searchParams.get("identity") === "organization"
      ? "organization"
      : null;
  const vercelConnectMode = credentialSource === "vercel_connect";
  const directOAuthCandidate = serviceSlug ?? sourceSlug;
  const directOAuthSource = credentialSource === "paperclip_vault"
    && isMcpDirectOAuthConnectSlug(directOAuthCandidate)
    ? directOAuthCandidate
    : null;
  // `source` is the generic curated-app route contract, not an OAuth-only
  // shortcut. Manual OAuth, API-key, no-auth, and configured MCP definitions
  // must all enter the same branded setup flow when Browse links to them.
  const routeAppKey = resolveAppsConnectRouteKey({ serviceSlug, appKey, sourceSlug });
  const zapierSource = (serviceSlug ?? sourceSlug ?? appKey) === "zapier";
  const requestedAppKey = zapierSource ? undefined : routeAppKey;
  const byo = Boolean(configuredConnection) || (host === "page" && (byoOnly || searchParams.get("byo") === "1"));
  const [restoredEnrollmentAccess] = useState<EnrollmentAccessState | null>(() =>
    host === "page"
      && searchParams.get("cloud_connector") === "enrolled"
      && requestedAppKey
      ? consumeEnrollmentAccessState(requestedAppKey)
      : null,
  );

  // Prefill arrives from the app page for reconnects; read once so later
  // wizard navigation doesn't fight the URL.
  const [prefill] = useState(() => {
    const rawLink = searchParams.get("link")?.trim() ?? "";
    return {
      link: /^https?:\/\//i.test(rawLink) ? rawLink : "",
      name: configuredConnection?.name ?? searchParams.get("name")?.trim() ?? "",
      applicationId: configuredConnection?.applicationId ?? (searchParams.get("applicationId")?.trim() || undefined),
    };
  });

  const [step, setStep] = useState<Step>(() => requestedConnectionInitialStep({
    requestedAppKey,
    routeStage,
    resumeConnectionId,
    hasPrefilledLink: Boolean(prefill.link),
    zapierSource,
  }));
  const [entry, setEntry] = useState<AppDefinition | null>(null);
  const [galleryName, setGalleryName] = useState("");
  const [linkUrl, setLinkUrl] = useState(prefill.link);
  const [linkName, setLinkName] = useState(prefill.name || (zapierSource ? "Zapier" : ""));
  const [linkNeedsKey, setLinkNeedsKey] = useState(false);
  const [linkKey, setLinkKey] = useState("");
  // Generic ("connect your own MCP server") flow state. `authMode: auto` is the
  // simple path: Paperclip probes the endpoint and branches on what it finds.
  const [linkAuthMode, setLinkAuthMode] = useState<GenericMcpAuthMode>("auto");
  const [linkHeaders, setLinkHeaders] = useState<CustomHeaderRow[]>(() => [newCustomHeaderRow()]);
  const [linkOAuthClientId, setLinkOAuthClientId] = useState("");
  const [linkOAuthClientSecret, setLinkOAuthClientSecret] = useState("");
  const [linkAdvancedOpen, setLinkAdvancedOpen] = useState(editAuthRequested);
  const [linkGuidance, setLinkGuidance] = useState<GenericConnectGuidance | null>(null);
  const [linkProbing, setLinkProbing] = useState(false);
  const [linkProbeResult, setLinkProbeResult] = useState<GenericMcpProbeResult | null>(null);
  const linkNameEditedRef = useRef(Boolean(prefill.name));
  const linkAuthManuallyChangedRef = useRef(false);
  const probeGuidanceActiveRef = useRef(false);
  const [genericOAuthPending, setGenericOAuthPending] = useState(false);
  const [credentials, setCredentials] = useState<Record<string, string>>({});
  const [curatedOAuthClientId, setCuratedOAuthClientId] = useState("");
  const [curatedOAuthClientSecret, setCuratedOAuthClientSecret] = useState("");
  const [vercelConnector, setVercelConnector] = useState("");
  const [connectionMethodKey, setConnectionMethodKey] = useState(aiConnection && aiConnection.mode !== "responsible_user" ? `ai-${aiConnection.method}` : "");
  const [configValues, setConfigValues] = useState<Record<string, string | boolean>>({});
  const [pluginSettings, setPluginSettings] = useState<Record<string, unknown>>({});
  const [googleSheetsLinks, setGoogleSheetsLinks] = useState("");
  const [googleSheetsError, setGoogleSheetsError] = useState<string | null>(null);
  const [connectResult, setConnectResult] = useState<ConnectToolAppResult | null>(null);
  const [enabled, setEnabled] = useState<Record<string, boolean>>({});
  const [access, setAccess] = useState<"all" | "specific">("all");
  const [agentIds, setAgentIds] = useState<Set<string>>(new Set());
  const [installAgentIds, setInstallAgentIds] = useState<Set<string>>(
    () => new Set(restoredEnrollmentAccess?.agentIds ?? (requestedAgentId ? [requestedAgentId] : [])),
  );
  /**
   * Access-step selections (PAP-17835). These are chosen before the credential
   * and committed with it, so they must survive a failed submit and a trip
   * backwards through the wizard.
   */
  const [grantKind, setGrantKind] = useState<ConnectionGrantKind>(
    restoredEnrollmentAccess?.grantKind ?? reconnectGrantKindHint ?? (requestedAgentId ? "user" : "organization"),
  );
  const [installChoice, setInstallChoice] = useState<"specific" | "all">(
    restoredEnrollmentAccess?.installChoice ?? (requestedAgentId ? "specific" : "all"),
  );
  const resumingAfterOAuthFailure = Boolean(
    resumeConnectionId
    && (oauthCallbackOutcome === "failed" || oauthCallbackOutcome === "denied"),
  );
  const [oauthPhase, setOAuthPhase] = useState<OAuthConnectPhase>(
    resumingAfterOAuthFailure ? "error" : "entry",
  );
  const [oauthError, setOAuthError] = useState<string | null>(() => {
    if (!resumingAfterOAuthFailure) return null;
    return oauthCallbackErrorMessage(oauthCallbackOutcome, oauthCallbackCode, oauthCallbackProviderError);
  });
  const [intentGitHubRecovery, setIntentGitHubRecovery] = useState<{ installationUrl: string | null; managementUrl: string | null } | null>(null);
  /** Host of the page the operator is about to be sent to, shown while redirecting. */
  const [authorizationHost, setAuthorizationHost] = useState<string | null>(null);
  const directOAuthAccessConfirmedRef = useRef(false);
  const directOAuthRetryingRef = useRef(false);
  // A draft that sign-in already created, to be resumed with an operator's own
  // OAuth client when automatic registration was refused.
  const customerClientResumeRef = useRef<string | null>(null);
  const genericDraftResume = useGenericDraftResume({ reconnectConnectionId });
  const hydratedResumeConnectionIdRef = useRef<string | null>(null);
  const [hydratedResumeConnectionId, setHydratedResumeConnectionId] = useState<string | null>(null);
  // Finishing a resumed unauthenticated/API-key draft activates that exact row.
  // Permit it through retained-draft validation only after this flow's own
  // finish request succeeds; an initially active resume remains invalid.
  const [completedResumeConnectionId, setCompletedResumeConnectionId] = useState<string | null>(null);
  const oauthPopupRef = useRef<Window | null>(null);
  const [dialogOAuthConnectionId, setDialogOAuthConnectionId] = useState<string | null>(null);
  const dialogOAuthBaselineRef = useRef<DialogOAuthBaseline | null>(null);
  const beginDialogOAuthTracking = useCallback((connection: ToolConnection) => {
    dialogOAuthBaselineRef.current = dialogOAuthBaselineFor(connection);
    setDialogOAuthConnectionId(connection.id);
  }, []);
  const [authorizationFallbackUrl, setAuthorizationFallbackUrl] = useState<string | null>(null);
  const [manualOAuthContext, setManualOAuthContext] = useState<{ connectionId: string; state: string; attemptId: number } | null>(null);
  const [manualOAuthError, setManualOAuthError] = useState<string | null>(null);
  const manualOAuthAttemptSeqRef = useRef(0);
  const activeManualOAuthAttemptRef = useRef<number | null>(null);
  const clearManualOAuthContext = useCallback(() => {
    activeManualOAuthAttemptRef.current = null;
    setManualOAuthContext(null);
    setManualOAuthError(null);
  }, []);
  const oauthHandoffAbortRef = useRef<AbortController | null>(null);
  const oauthLookupScope = JSON.stringify([selectedCompanyId, requestedAppKey, resumeConnectionId, connectionIntentId, credentialSource, host, createNewConnection]);
  const oauthLookupScopeRef = useRef(oauthLookupScope);
  oauthLookupScopeRef.current = oauthLookupScope;
  const pendingOAuthLookupRef = useRef<{ scope: string; account: ReturnType<typeof bindAccount> } | null>(null);
  const cancelOAuthLookup = useCallback(() => {
    if (!pendingOAuthLookupRef.current) return false;
    pendingOAuthLookupRef.current = null;
    directOAuthRetryingRef.current = false;
    oauthPopupRef.current?.close();
    oauthPopupRef.current = null;
    return true;
  }, []);
  const firstSignInDraftRef = useRef<string | null>(null);
  const trackFirstSignInDraft = useCallback((connection: Pick<ToolConnection, "id" | "status"> | undefined) => {
    firstSignInDraftRef.current = connection?.status === "draft" && !resumeConnectionId && !reconnectConnectionId && !connectionIntentId
      ? connection.id
      : null;
  }, [connectionIntentId, reconnectConnectionId, resumeConnectionId]);
  const [cancellingSignIn, setCancellingSignIn] = useState(false);
  const cancelFirstSignInDraft = useCallback(async (): Promise<boolean> => {
    const connectionId = firstSignInDraftRef.current;
    if (!connectionId || !selectedCompanyId) return true;
    setCancellingSignIn(true);
    try {
      await toolsApi.cancelFirstSignIn(connectionId);
    } catch (error) {
      pushToast({ title: "Couldn’t cancel sign-in", body: `${describeError(error).body} Click Cancel to try again.`, tone: "error" });
      return false;
    } finally {
      setCancellingSignIn(false);
    }
    firstSignInDraftRef.current = null;
    genericDraftResume.clear(connectionId);
    setConnectResult((current) => current?.connectionId === connectionId ? null : current);
    void queryClient.invalidateQueries({ queryKey: queryKeys.tools.connections(selectedCompanyId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.tools.applications(selectedCompanyId) });
    return true;
  }, [genericDraftResume, pushToast, queryClient, selectedCompanyId]);
  useEffect(() => {
    if (pendingOAuthLookupRef.current && pendingOAuthLookupRef.current.scope !== oauthLookupScope) {
      cancelOAuthLookup();
      setOAuthPhase("entry");
      setOAuthError(null);
    }
  }, [cancelOAuthLookup, oauthLookupScope]);
  useEffect(() => () => { cancelOAuthLookup(); }, [cancelOAuthLookup]);

  const [showConnectionChoice, setShowConnectionChoice] = useState(
    existingConnections.length > 0 && Boolean(onUseExisting),
  );
  const [existingConnectionPendingId, setExistingConnectionPendingId] = useState<string | null>(null);
  const [existingConnectionError, setExistingConnectionError] = useState<string | null>(null);
  const [unavailableReconnectId, setUnavailableReconnectId] = useState<string | null>(null);

  const reserveOAuthPopup = useCallback(() => {
    if (oauthPopupRef.current?.closed === false) return;
    const handedOver = takeOneClickPopup();
    if (handedOver) {
      oauthPopupRef.current = handedOver;
      return;
    }
    try {
      oauthPopupRef.current = window.open("about:blank", "_blank", "popup,width=720,height=760,resizable=yes,scrollbars=yes");
      // Task-bound setup can resume in either host and needs its existing
      // origin-checked callback. Standalone flows verify saved state instead.
      if (oauthPopupRef.current && !connectionIntentId) oauthPopupRef.current.opener = null;
    } catch { oauthPopupRef.current = null; }
  }, [connectionIntentId]);

  // One-click connect: Browse asked for sign-in to start without the
  // confirmation screen and already opened the window. The render below says
  // whether this app really qualifies; anything else keeps the screen and
  // closes the window Browse opened.
  const oneClickRequested = searchParams.get(ONE_CLICK_PARAM) === "1";
  const oneClickRef = useRef<{ eligible: boolean; begin: () => void } | null>(null);
  const oneClickHandledRef = useRef(false);
  oneClickRef.current = null;
  useEffect(() => {
    if (!oneClickRequested || oneClickHandledRef.current) return;
    const decision = oneClickRef.current;
    if (!decision) return;
    oneClickHandledRef.current = true;
    // Only a window opened by the card's own click can carry sign-in. After a
    // reload there is none, and the ordinary confirmation screen stays.
    if (decision.eligible && hasOneClickPopup()) decision.begin();
    else releaseOneClickPopup();
  });

  const openAuthorization = useCallback((url: string) => {
    setAuthorizationFallbackUrl(url);
    const popup = oauthPopupRef.current;
    if (!popup || popup.closed) {
      setOAuthPhase("error");
      setOAuthError("Paperclip couldn’t open the sign-in window. Open sign-in in a new tab to continue.");
      onPhaseChange?.("needs_retry");
      return;
    }
    popup.location.assign(url);
    popup.focus();
  }, [host, onPhaseChange]);

  const openAuthorizationTab = useCallback(() => {
    // Let a real link own navigation. Some embedded browsers return a window
    // proxy from window.open without opening a usable authorization tab.
    oauthPopupRef.current = null;
    setOAuthError(null);
    setIntentGitHubRecovery(null);
    setOAuthPhase("redirecting");
    onPhaseChange?.("authorizing");
  }, [onPhaseChange]);

  useEffect(() => {
    if (oauthPhase !== "redirecting" || dialogOAuthConnectionId) return;
    const timer = window.setInterval(() => {
      if (!oauthPopupRef.current?.closed) return;
      setOAuthPhase("error");
      setOAuthError("The sign-in window closed. If authorization did not finish, try again.");
      setAuthorizationFallbackUrl(null);
      onPhaseChange?.("needs_retry");
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [dialogOAuthConnectionId, host, oauthPhase, onPhaseChange]);

  const prepareAndOpenOAuth = useCallback(async (
    start: Pick<ToolOAuthStartResult, "authorizationUrl" | "handoff"> & { connectionId?: string },
  ) => {
    setIntentGitHubRecovery(null);
    setManualOAuthError(null);
    oauthHandoffAbortRef.current?.abort();
    const controller = new AbortController();
    oauthHandoffAbortRef.current = controller;
    try {
      const target = await prepareOAuthNavigation(start, { signal: controller.signal });
      if (target.kind === "reauthentication") {
        const destination = oauthPopupRef.current;
        if (!destination || destination.closed || !start.handoff) {
          throw new Error("Paperclip couldn’t preserve this sign-in while refreshing your account.");
        }
        const pendingHandoff = start.handoff.kind !== "paperclip_cloud"
          || start.handoff.handoffPath !== undefined
          || start.handoff.reauthPath !== undefined
          ? start.handoff
          : start.handoff.session;
        savePendingCloudHandoff(pendingHandoff, destination.sessionStorage);
        clearManualOAuthContext();
        setOAuthPhase("starting");
      } else {
        setAuthorizationHost(target.host);
        let parsedState: string | null = null;
        let isDirectLocalCallback = false;
        if (!start.handoff) {
          try {
            const parsedTarget = new URL(target.url);
            parsedState = parsedTarget.searchParams.get("state");
            const redirectParam = parsedTarget.searchParams.get("redirect_uri");
            isDirectLocalCallback = Boolean(
              redirectParam
              && new URL(redirectParam).pathname === "/api/tools/oauth/callback",
            );
          } catch {
            parsedState = null;
            isDirectLocalCallback = false;
          }
        }
        const activeConnectionId = start.connectionId ?? dialogOAuthConnectionId ?? null;
        if (!start.handoff && isDirectLocalCallback && activeConnectionId && parsedState) {
          manualOAuthAttemptSeqRef.current += 1;
          const attemptId = manualOAuthAttemptSeqRef.current;
          activeManualOAuthAttemptRef.current = attemptId;
          setManualOAuthContext({ connectionId: activeConnectionId, state: parsedState, attemptId });
          setManualOAuthError(null);
        } else {
          clearManualOAuthContext();
        }
        setOAuthPhase("redirecting");
      }
      openAuthorization(target.url);
      if (target.kind === "reauthentication") setAuthorizationFallbackUrl(null);
    } catch (error) {
      if (controller.signal.aborted) return;
      oauthPopupRef.current?.close();
      oauthPopupRef.current = null;
      clearManualOAuthContext();
      setOAuthPhase("error");
      setOAuthError(describeError(error).body);
      onPhaseChange?.("needs_retry");
    } finally {
      if (oauthHandoffAbortRef.current === controller) oauthHandoffAbortRef.current = null;
    }
  }, [clearManualOAuthContext, dialogOAuthConnectionId, host, onPhaseChange, openAuthorization]);

  useEffect(() => () => {
    oauthHandoffAbortRef.current?.abort();
    activeManualOAuthAttemptRef.current = null;
  }, []);

  useEffect(() => {
    if (!connectionIntentId) return;
    let disposed = false;
    const receiveOAuthOutcome = async (event: MessageEvent) => {
      const outcome = readConnectionIntentOAuthOutcome(event, window.location.origin, connectionIntentId);
      if (!outcome && isMissingOAuthStateMessage(event, window.location.origin, oauthPopupRef.current)) {
        setOAuthPhase("error");
        setOAuthError(oauthFailureMessage("oauth_state_missing"));
        return;
      }
      if (outcome === "connected") {
        setOAuthPhase("entry");
        setAuthorizationFallbackUrl(null);
        if (onComplete) onComplete({ resolvedByCallback: true });
        else if (host === "page") {
          const account = bindAccount(queryClient);
          try {
            const verified = await connectionIntentsApi.setupOptions(connectionIntentId);
            if (disposed || !account.isCurrentScope()) return;
            if (verified.interaction.status !== "accepted") throw new Error("Authorization has not been confirmed yet. Try again.");
            navigate(`/issues/${verified.interaction.issueId}`);
          } catch (error) {
            if (disposed || !account.isCurrentScope()) return;
            setOAuthPhase("error");
            setOAuthError(describeError(error).body);
          }
        }
        return;
      }
      if (outcome === "declined") {
        setAuthorizationFallbackUrl(null);
        setOAuthPhase("error");
        const providerError = readConnectionIntentOAuthProviderError(event.data);
        setOAuthError(
          providerError && providerError !== "access_denied"
            ? oauthFailureMessage(readConnectionIntentOAuthFailureCode(event.data), providerError)
            : "Authorization was cancelled. You can try again.",
        );
        onPhaseChange?.("needs_retry");
        return;
      }
      if (outcome !== "failed") return;
      setAuthorizationFallbackUrl(null);
      setOAuthPhase("error");
      setIntentGitHubRecovery(readConnectionIntentGitHubRecovery(event.data));
      setOAuthError(oauthFailureMessage(
        readConnectionIntentOAuthFailureCode(event.data),
        readConnectionIntentOAuthProviderError(event.data),
      ));
    };
    window.addEventListener("message", receiveOAuthOutcome);
    return () => { disposed = true; window.removeEventListener("message", receiveOAuthOutcome); };
  }, [connectionIntentId, host, onComplete, onOAuthDeclined, navigate, queryClient, selectedCompanyId]);

  // Standalone dialog hosts have no task interaction to receive a callback.
  // Wait for this popup to return to our origin, then verify durable state via
  // the API. Provider-window contents never determine the saved connection.
  useEffect(() => {
    if (connectionIntentId || !dialogOAuthConnectionId) return;
    let cancelled = false;
    let checking = false;
    let detachedTicks = 0;
    const finishIfActivated = async (popupToClose: Window | null) => {
      checking = true;
      try {
        const connection = await toolsApi.getConnection(dialogOAuthConnectionId, { fresh: true });
        if (
          !cancelled &&
          hasDialogOAuthCompleted(connection, dialogOAuthBaselineRef.current, Boolean(popupToClose))
        ) {
          dialogOAuthBaselineRef.current = null;
          setDialogOAuthConnectionId(null);
          setAuthorizationFallbackUrl(null);
          popupToClose?.close();
          if (selectedCompanyId) {
            queryClient.invalidateQueries({ queryKey: queryKeys.tools.connection(connection.id) });
            queryClient.invalidateQueries({ queryKey: queryKeys.tools.connections(selectedCompanyId) });
            queryClient.invalidateQueries({ queryKey: queryKeys.apps.attention(selectedCompanyId) });
          }
          if (onComplete) onComplete({ connectionId: connection.id });
          else navigate(`/apps/${connection.id}/permissions`);
          return true;
        }
      } catch {
        if (!cancelled && popupToClose) {
          setDialogOAuthConnectionId(null);
          setOAuthPhase("error");
          setOAuthError("Could not confirm the connection. Try again.");
        }
      } finally {
        checking = false;
      }
      return false;
    };
    const timer = window.setInterval(async () => {
      if (checking || cancelled) return;
      const popup = oauthPopupRef.current;
      // When the user opened sign-in via the native new-tab link, there is no
      // Window handle to inspect; poll the connection record directly instead.
      if (!popup) {
        detachedTicks += 1;
        if (detachedTicks % 2 !== 0) return;
        await finishIfActivated(null);
        return;
      }
      if (popup.closed) {
        oauthPopupRef.current = null;
        await finishIfActivated(null);
        return;
      }
      const outcome = readOAuthWindowOutcome(popup, dialogOAuthConnectionId);
      if (outcome === "waiting") return;
      if (outcome !== "connected") {
        const failure = readOAuthWindowFailureDetails(popup, dialogOAuthConnectionId);
        setDialogOAuthConnectionId(null);
        setAuthorizationFallbackUrl(null);
        setOAuthPhase("error");
        setOAuthError(
          outcome === "denied" || outcome === "failed"
            ? oauthCallbackErrorMessage(outcome, failure?.code ?? null, failure?.providerError ?? null)
            : "Authorization did not complete. Finish setup in the sign-in window or try again.",
        );
        return;
      }
      await finishIfActivated(popup);
    }, 1000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [connectionIntentId, dialogOAuthConnectionId, host, navigate, onComplete, queryClient, selectedCompanyId]);

  const resetGenericAuthState = () => {
    setLinkAuthMode("auto");
    setLinkHeaders([newCustomHeaderRow()]);
    setLinkOAuthClientId("");
    setLinkOAuthClientSecret("");
    setLinkAdvancedOpen(false);
    setLinkGuidance(null);
    setGenericOAuthPending(false);
    clearManualOAuthContext();
  };

  /**
   * Switch to a curated app's branded setup. Reached from the gallery grid and, as
   * a convenience, from the guided generic flow when the pasted endpoint matches a
   * definition — the generic path stays available either way.
   */
  const useMatchedGalleryEntry = (picked: AppDefinition) => {
    if (host === "page" && !connectionIntentId && credentialSource === "paperclip_vault" && isRemoteMcpConnectorId(picked.slug)) {
      navigate(`/apps/connect?source=${picked.slug}`);
      return;
    }
    if (picked.slug === "zapier") {
      setEntry(null);
      setGalleryName("");
      setLinkUrl("");
      setLinkName("Zapier");
      setLinkNeedsKey(false);
      setLinkKey("");
      resetGenericAuthState();
      setCredentials({});
      setConnectResult(null);
      setStep("key");
      navigate(withConnectionIntent("/apps/connect?source=zapier", connectionIntentId));
      return;
    }
    if (credentialSource === "paperclip_vault" && canUseAutomaticOAuthFastPath(picked)) {
      navigate(appSourceConnectHref(picked.slug, connectionIntentId));
      return;
    }
    setEntry(picked);
    setGalleryName(picked.name);
    setLinkUrl("");
    setLinkName("");
    setLinkNeedsKey(false);
    setLinkKey("");
    resetGenericAuthState();
    setCredentials({});
    setCuratedOAuthClientId("");
    setCuratedOAuthClientSecret("");
    setVercelConnector("");
    const methods = connectionMethodsForCredentialSource(picked, credentialSource);
    const initialMethod = recommendedSetupConnectionMethod(methods);
    setConnectionMethodKey(initialMethod?.key ?? "");
    setConfigValues(defaultMethodConfig(initialMethod));
    setGoogleSheetsLinks("");
    setGoogleSheetsError(null);
    setConnectResult(null);
    setInstallAgentIds(new Set(requestedAgentId ? [requestedAgentId] : []));
    setInstallChoice(defaultInstallChoiceFor(initialMethod, requestedAgentId));
    setGrantKind(reconnectGrantKind ?? defaultGrantKindFor(initialMethod, Boolean(requestedAgentId), picked.slug));
    setStep("key");
    navigate(
      credentialSource === "vercel_connect"
        ? withConnectionIntent(vercelConnectSourceHref(picked.slug), connectionIntentId)
        : appSourceConnectHref(picked.slug, connectionIntentId),
    );
  };

  const backToGallery = () => {
    cancelOAuthLookup();
    // Back is a wizard transition, so keep the selected app and entered draft
    // intact. Picking another connector will replace that state explicitly.
    setStep("gallery");
    navigate(withConnectionIntent(
      credentialSource === "vercel_connect"
        ? vercelConnectSourceHref()
        : byoOnly ? "/apps/byo" : "/apps",
      connectionIntentId,
    ));
  };

  useEffect(() => {
    if (host !== "page") return;
    setBreadcrumbs([
      { label: "Plugins", href: "/apps" },
      { label: vercelConnectMode ? "Vercel Connect" : byoOnly ? "Connect your own tool" : "Connect an app" },
    ]);
    return () => setBreadcrumbs([]);
  }, [byoOnly, host, setBreadcrumbs, vercelConnectMode]);

  const galleryQuery = useQuery({
    queryKey: queryKeys.apps.gallery(selectedCompanyId ?? "__none__"),
    queryFn: () => toolsApi.listGallery(selectedCompanyId!),
    select: useCallback((data: Awaited<ReturnType<typeof toolsApi.listGallery>>) => connectionIntentId || aiConnection ? {
      ...data,
      apps: data.apps.map(app => ({ ...app, methods: app.methods.filter(method => aiConnection ? method.ai?.provider === aiConnection.provider && (aiConnection.mode === "responsible_user" || method.ai.method === aiConnection.method) : method.transport !== "runtime_auth") })).filter(app => app.methods.length > 0),
    } : data, [connectionIntentId, aiConnection?.provider, aiConnection?.method, aiConnection?.mode]),
    enabled: !!selectedCompanyId,
  });
  const galleryView = useQueryView(galleryQuery);
  const callbackUrlForSetup = oauthCallbackUrlForBrowser(
    window.location.origin,
    galleryQuery.data?.oauthCallbackUrl,
  );
  // Use the same visible catalog for cards and every branded URL shortcut.
  // Generic custom URLs remain usable without selecting a hidden provider.
  const visibleGalleryApps = useMemo(
    () => (galleryQuery.data?.apps ?? []).filter((app) => (memoryConnectorsEnabled || !isMemoryConnectorId(app.slug))
      && connectorAvailability.enabled(app)).filter((app) =>
      chatProviderVisible(app.slug, chatConnectorsEnabled) ||
      !app.methods.some((method) => method.purpose === "channel") ||
      appSupportsToolCatalogSetup(app),
    ),
    [galleryQuery.data, chatConnectorsEnabled, memoryConnectorsEnabled, connectorAvailability.enabled],
  );
  const cloudInstance = useCloudInstance();
  const bundledRequestedDefinition = requestedAppKey
    ? getConnectableAppDefinition(requestedAppKey)
    : null;
  const fullRequestedDefinition = bundledRequestedDefinition
    ? appDefinitionForDeployment(bundledRequestedDefinition, { cloudHosted: Boolean(cloudInstance) })
    : null;
  const fallbackNonManagedMethod = getManagedConnectorFallbackMethod(entry);
  const fallbackNonManagedMethods = useMemo(() => {
    if (!entry) return [];
    const nonManaged = availableToolConnectionMethods(entry).filter(
      (candidate) => candidate.oauthStrategy !== "paperclip_cloud_connector",
    );
    if (!fallbackNonManagedMethod) return nonManaged;
    return [
      fallbackNonManagedMethod,
      ...nonManaged.filter((candidate) => candidate.key !== fallbackNonManagedMethod.key),
    ];
  }, [entry, fallbackNonManagedMethod]);
  const activeMethodKey = connectionMethodKey || requestedMethodKey;
  const activeMethod = activeMethodKey
    ? fullRequestedDefinition?.methods.find((candidate) => candidate.key === activeMethodKey)
      ?? entry?.methods.find((candidate) => candidate.key === activeMethodKey)
      ?? null
    : null;
  const requestedDefinitionUsesManagedConnector = activeMethod
    ? connectionMethodUsesManagedConnector(activeMethod)
    : Boolean(fullRequestedDefinition?.methods.some(connectionMethodUsesManagedConnector));
  const entryAdvertisesManagedConnector = Boolean(
    entry?.methods.some(connectionMethodUsesManagedConnector),
  );
  // Before a self-hosted instance enrolls, the server intentionally withholds
  // platform-managed methods from the advertised gallery. The setup route still
  // needs the managed method's identity model, labels, and defaults because the
  // next step is enrollment for that exact method—not the visible PAT/BYO
  // compatibility fallback.
  const preEnrollmentManagedMethod = entry
    && requestedDefinitionUsesManagedConnector
    && !entryAdvertisesManagedConnector
    ? recommendedManagedConnectorMethod(fullRequestedDefinition)
    : null;
  const [enrollmentAuthorizationUrl, setEnrollmentAuthorizationUrl] = useState<string | null>(null);
  const connectorEnrollmentQuery = useQuery({
    queryKey: ["cloud-connector", "enrollment"],
    queryFn: () => toolsApi.getCloudConnectorEnrollment(),
    refetchInterval: enrollmentAuthorizationUrl ? 2_000 : false,
    enabled: Boolean(
      selectedCompanyId
      && requestedDefinitionUsesManagedConnector
      && !entryAdvertisesManagedConnector
    ),
  });
  const connectorEnrollmentView = useQueryView(connectorEnrollmentQuery);
  const [connectorEnrollmentError, setConnectorEnrollmentError] = useState<string | null>(null);
  const [connectorEnrollmentAdvancedOpen, setConnectorEnrollmentAdvancedOpen] = useState(false);
  const closeEnrollmentPopup = useCallback(() => {
    oauthPopupRef.current?.close();
    oauthPopupRef.current = null;
    setEnrollmentAuthorizationUrl(null);
  }, []);
  const preserveEnrollmentAccess = useCallback(() => {
    if (!selectedCompanyId || !requestedAppKey) return;
    saveEnrollmentAccessState(selectedCompanyId, requestedAppKey, {
      grantKind,
      installChoice,
      agentIds: installChoice === "specific" ? [...installAgentIds] : [],
    });
  }, [grantKind, installAgentIds, installChoice, requestedAppKey, selectedCompanyId]);
  const openConnectorEnrollment = useCallback((verificationUrl: string) => {
    const target = resolveAuthorizationTarget(verificationUrl);
    if (!target.ok) {
      closeEnrollmentPopup();
      setConnectorEnrollmentError(target.message);
      return;
    }
    setEnrollmentAuthorizationUrl(target.url);
    const popup = oauthPopupRef.current;
    if (popup && !popup.closed) {
      popup.location.assign(target.url);
      popup.focus();
    } else {
      setConnectorEnrollmentError("Open authorization in a new tab to continue.");
    }
  }, [host, closeEnrollmentPopup]);
  useEffect(() => {
    if (!enrollmentAuthorizationUrl || connectorEnrollmentQuery.data?.status !== "active") return;
    // Enrollment is only a prerequisite. Re-read the server catalog and keep
    // the task's access selection and interaction binding in this dialog.
    // The enrollment window is released, not reused: it closes if it came
    // back here and stays open if the provider still shows its own page.
    // The next sign-in opens a new window.
    const enrollmentWindow = oauthPopupRef.current;
    oauthPopupRef.current = null;
    setEnrollmentAuthorizationUrl(null);
    settleEnrollmentWindow(enrollmentWindow, window.location.origin);
    setConnectorEnrollmentError(null);
    void galleryQuery.refetch();
  }, [enrollmentAuthorizationUrl, connectorEnrollmentQuery.data?.status, galleryQuery.refetch]);
  const startConnectorEnrollment = useMutation({
    mutationFn: () => toolsApi.startCloudConnectorEnrollment(
      selectedCompanyId!,
      selectedCompany?.name,
      requestedAppKey
        ? appConnectHref(requestedAppKey, "key", credentialSource, {
            resumeConnectionId,
            reconnectConnectionId,
            interactionId: connectionIntentId,
          }) + (host === "dialog" ? "&enrollment_host=dialog" : "")
        : undefined,
    ),
    onSuccess: (status) => {
      if (!status.verificationUrl) {
        closeEnrollmentPopup();
        setConnectorEnrollmentError("Paperclip Cloud did not return an enrollment link. Try again.");
        return;
      }
      openConnectorEnrollment(status.verificationUrl);
    },
    onError: (error) => {
      closeEnrollmentPopup();
      setConnectorEnrollmentError(
        describeError(error).body,
      );
    },
  });
  const applicationsQuery = useQuery({
    ...toolApplicationsQuery(selectedCompanyId ?? "__none__"),
    enabled: !!selectedCompanyId && (!!directOAuthSource || !!resumeConnectionId || !!reconnectConnectionId),
    refetchOnMount: "always",
  });
  const connectionsQuery = useQuery({
    ...toolConnectionsQuery(selectedCompanyId ?? "__none__"),
    enabled: !!selectedCompanyId && (!!directOAuthSource || !!resumeConnectionId || !!reconnectConnectionId),
    refetchOnMount: "always",
  });
  const applicationsView = useQueryView(applicationsQuery);
  const connectionsView = useQueryView(connectionsQuery);
  const selectedSetupMethod = useMemo(
    () => (entry ? availableToolConnectionMethod(entry, connectionMethodKey || null) : null),
    [entry, connectionMethodKey],
  );
  const existingOAuthConnection = useMemo(
    () => forceNewConnection ? null : reusableOAuthConnection(
      directOAuthSource,
      applicationsQuery.data?.applications ?? [],
      connectionsQuery.data?.connections ?? [],
      {
        ...(createNewConnection ? { applicationId: prefill.applicationId, draftOnly: true } : {}),
        method: selectedSetupMethod,
      },
    ),
    [
      applicationsQuery.data,
      connectionsQuery.data,
      createNewConnection,
      directOAuthSource,
      prefill.applicationId,
      forceNewConnection,
      selectedSetupMethod,
    ],
  );
  const reconnectConnection = useMemo(
    () => reconnectConnectionId
      ? (connectionsQuery.data?.connections ?? []).find((connection) => connection.id === reconnectConnectionId) ?? null
      : null,
    [connectionsQuery.data, reconnectConnectionId],
  );
  const seededReconnectEndpoint = useRef<string | null>(null);
  useEffect(() => {
    // Task choices contain selection metadata only. Load the endpoint through
    // the existing authorized connection query, once, without overwriting edits.
    if (!configuredConnection || !connectionsQuery.isFetchedAfterMount || !reconnectConnection
      || seededReconnectEndpoint.current === reconnectConnection.id) return;
    const endpoint = reconnectConnection.config?.url
      ?? reconnectConnection.transportConfig?.url
      ?? reconnectConnection.transportConfig?.serverUrl
      ?? reconnectConnection.config?.serverUrl;
    if (typeof endpoint !== "string" || !/^https?:\/\//i.test(endpoint)) return;
    seededReconnectEndpoint.current = reconnectConnection.id;
    setLinkUrl((current) => current || endpoint);
  }, [configuredConnection, connectionsQuery.isFetchedAfterMount, reconnectConnection]);
  const reconnectApplication = useMemo(
    () => reconnectConnection
      ? (applicationsQuery.data?.applications ?? []).find(
        (application) => application.id === reconnectConnection.applicationId,
      ) ?? null
      : null,
    [applicationsQuery.data, reconnectConnection],
  );
  const reconnectSourceMatches = retainedReconnectMatches({
    requestedAppKey,
    byo,
    applicationId: prefill.applicationId,
    reconnectConnection,
    reconnectApplication,
  });
  const resumeConnection = useMemo(
    () => resumeConnectionId
      ? (connectionsQuery.data?.connections ?? []).find((connection) => connection.id === resumeConnectionId) ?? null
      : null,
    [connectionsQuery.data, resumeConnectionId],
  );
  const awsRoleSetup = useAwsRoleSetupStep({
    appSlug: entry?.slug, methodKey: connectionMethodKey, reconnectConnectionId: reconnectConnectionId ?? null, resumeConnection,
  });
  const resumeApplication = useMemo(
    () => resumeConnection
      ? (applicationsQuery.data?.applications ?? []).find(
        (application) => application.id === resumeConnection.applicationId,
      ) ?? null
      : null,
    [applicationsQuery.data, resumeConnection],
  );
  const completedRouteResumeConnectionId = routeStage === "complete"
    && resumeConnection?.status === "active"
    ? resumeConnection.id
    : null;
  const resumeSourceMatches = requestedAppKey
    ? retainedResumeMatches({
      requestedAppKey,
      resumeConnection,
      resumeApplication,
      completedResumeConnectionId: completedResumeConnectionId ?? completedRouteResumeConnectionId,
    })
    : Boolean(
      byo
      && resumeConnection
      && resumeApplication
      && resumeConnection.transport === "mcp_remote"
      && !appConnectionSourceSlug(resumeConnection)
      && !appApplicationSourceSlug(resumeApplication)
      && resumeConnection.applicationId === resumeApplication.id
      && resumeConnection.companyId === resumeApplication.companyId
      && (
        resumeConnection.status === "draft"
        || (resumeConnection.status === "active" && resumeConnection.id === (completedResumeConnectionId ?? completedRouteResumeConnectionId))
      ),
    );
  const identityConnection = resumeConnection ?? reconnectConnection;
  const retainedManualOAuth = identityConnection
    && identityConnection.ownership !== "dcr"
    && identityConnection.config?.oauth
    && typeof identityConnection.config.oauth === "object"
    && !Array.isArray(identityConnection.config.oauth)
    ? (identityConnection.config.oauth as {
        clientId?: unknown;
        clientRegistrationSource?: unknown;
        clientRedirectUri?: unknown;
      })
    : null;
  const reusingRetainedManualClient =
    retainedManualOAuth?.clientRegistrationSource === "manual"
    && typeof retainedManualOAuth.clientId === "string"
    && retainedManualOAuth.clientId.trim().length > 0
    && linkOAuthClientId.trim() === retainedManualOAuth.clientId.trim();
  const genericMcpCallbackUrl = reusingRetainedManualClient
    ? (typeof retainedManualOAuth.clientRedirectUri === "string" && retainedManualOAuth.clientRedirectUri.trim()
        ? retainedManualOAuth.clientRedirectUri.trim()
        : callbackUrlForSetup)
    : (linkProbeResult?.oauthCallbackUrl ?? galleryQuery.data?.mcpOAuthCallbackUrl ?? callbackUrlForSetup);
  useEffect(() => {
    workspaceSelectionRef.current = null;
    setWorkspaceConsent(null);
    setWorkspaceConnection(undefined);
    setWorkspaceDraft(undefined);
  }, [selectedCompanyId, requestedAppKey, identityConnection?.id]);
  const reconnectGrantKind: ConnectionGrantKind | null = identityConnection
    ? identityConnection.credentialPolicy === "per_user"
      ? "user"
      : identityConnection.credentialPolicy === "per_agent"
        ? "agent"
      : "organization"
    : reconnectGrantKindHint;
  const resumableOAuthConnection = resumeConnection?.authKind === "oauth"
    && (!entry || (selectedSetupMethod !== null && oauthConnectionMatchesMethod(resumeConnection, selectedSetupMethod)))
    ? resumeConnection
    : existingOAuthConnection;
  const existingOAuthGrantKind: ConnectionGrantKind | null =
    selectedSetupMethod?.auth === "oauth" && existingOAuthConnection
      ? existingOAuthConnection.credentialPolicy === "per_user"
        ? "user"
        : existingOAuthConnection.credentialPolicy === "per_agent"
          ? "agent"
        : "organization"
      : null;
  const fixedGrantKind = reconnectGrantKind ?? existingOAuthGrantKind ?? (requiredAiOwnership === "shared" ? "organization" : null);

  useEffect(() => {
    if (fixedGrantKind) setGrantKind(fixedGrantKind);
  }, [fixedGrantKind]);

  // A curated definition covering the pasted endpoint is offered as a branded
  // convenience only; the generic flow remains the default and stays complete.
  const linkMatchedEntry = useMemo(
    () => (linkUrl && !entry ? getAppDefinitionForUrl(linkUrl, visibleGalleryApps) : null),
    [entry, visibleGalleryApps, linkUrl],
  );

  // Apps with an advanced PAT option still need OAuth progress and recovery
  // screens when their selected method is managed sign-in.
  const entryAutomaticOAuthMethod = selectedSetupMethod && connectionMethodSupportsAutomaticOAuth(selectedSetupMethod)
    ? selectedSetupMethod
    : automaticOAuthMethod(entry);
  const automaticOAuthEntry = credentialSource === "paperclip_vault" && entryAutomaticOAuthMethod ? entry : null;
  const directOAuthEntry = credentialSource === "paperclip_vault" && canUseAutomaticOAuthFastPath(entry) ? entry : null;
  const directOAuthLookupPending = Boolean(directOAuthSource) && (
    !applicationsQuery.isFetchedAfterMount || !connectionsQuery.isFetchedAfterMount
  );

  const setAppStep = (nextStep: Step) => {
    setStep(nextStep);
    if (entry) {
      navigate(appConnectHref(entry.slug, nextStep, credentialSource, {
        connectionMethodKey: entry.methods.find(method => method.key === connectionMethodKey)?.ai ? connectionMethodKey : undefined,
        resumeConnectionId,
        reconnectConnectionId,
        interactionId: connectionIntentId,
      }));
    }
  };

  const applyGenericConnectGuidance = useCallback((guidance: GenericConnectGuidance) => {
    const patch = genericGuidanceFormPatch(guidance);
    setLinkGuidance(patch.guidance);
    setGenericOAuthPending(patch.genericOAuthPending);
    if (patch.authMode !== undefined) setLinkAuthMode(patch.authMode);
    if (patch.needsKey !== undefined) setLinkNeedsKey(patch.needsKey);
    if (patch.advancedOpen !== undefined) setLinkAdvancedOpen(patch.advancedOpen);
  }, []);

  const oauthStartMutation = useMutation({
    // Retry/reconnect reads identity from the durable connection. Provider is
    // not identity: an organization Notion connection must stay organization-
    // scoped, while a personal one must put its token back on that user grant.
    mutationFn: async (connection: ToolConnection) => {
      // Resumed setup hides audience controls and promises to retain access.
      // Leave the durable selection untouched instead of saving form defaults.
      if (connectionIntentId && !aiConnection && !resumeConnectionId && !reconnectConnection && !resumableOAuthConnection) {
        if (requiredAgentId && installChoice !== "all" && !installAgentIds.has(requiredAgentId)) {
          throw new Error("Include the requesting agent or choose all agents to continue this task.");
        }
        await connectionIntentsApi.setPhase(connectionIntentId, "authorizing", {
          connectionId: connection.id,
          access: installChoice === "all" ? "all_agents" : { agentIds: [...installAgentIds] },
        });
      }
      return toolsApi.startOAuth(connection.id, {
      ...(isGoogleWorkspaceUnifiedSlug(connection.config?.sourceTemplateKey) && workspaceSelectionRef.current ? { workspaceServices: workspaceSelectionRef.current } : {}),
      asCurrentUser: connection.credentialPolicy === "per_user",
      ...(connection.credentialPolicy === "per_agent"
        ? { asAgentId: configuredAgentIdentity(connection) ?? [...installAgentIds][0] }
        : {}),
      ...(connectionIntentId ? { interactionId: connectionIntentId } : {}),
      });
    },
    onSuccess: (start) => void prepareAndOpenOAuth(start),
    onError: (error, connection) => {
      oauthPopupRef.current?.close();
      oauthPopupRef.current = null;
      workspaceSelectionRef.current = null;
      if (!entry && linkUrl) {
        const { code, providerError, upstreamStatus, connectionId } = readOAuthApiErrorDetails(error);
        const draftConnectionId = connectionId ?? (connection.status === "draft" ? connection.id : null);
        genericDraftResume.remember(draftConnectionId, {
          linkUrl,
          companyId: selectedCompanyId,
          grantKind: grantKindFromConnection(connection),
          subjectAgentId: configuredAgentIdentity(connection) ?? ([...installAgentIds][0] ?? null),
        });
        const guidance = genericConnectGuidance(code, describeError(error).body, { providerError, upstreamStatus });
        if (guidance.focus === "oauth_client") {
          applyGenericConnectGuidance(guidance);
          setOAuthPhase("entry");
          setOAuthError(null);
          onPhaseChange?.("needs_retry");
          return;
        }
      }
      setOAuthPhase("error");
      onPhaseChange?.("needs_retry");
      setOAuthError(oauthStartFailureMessage(error, describeError(error).body));
    },
  });
  const completeOAuthCodeMutation = useMutation({
    mutationFn: async (variables: { input: string; connectionId: string; state: string; attemptId: number }) => {
      return toolsApi.completeOAuthCode(variables.connectionId, {
        input: variables.input,
        state: variables.state,
      });
    },
    onSuccess: (result, variables) => {
      if (activeManualOAuthAttemptRef.current !== variables.attemptId) return;
      oauthPopupRef.current?.close();
      oauthPopupRef.current = null;
      firstSignInDraftRef.current = null;
      setDialogOAuthConnectionId(null);
      setAuthorizationFallbackUrl(null);
      clearManualOAuthContext();
      setGenericOAuthPending(false);
      setOAuthPhase("entry");
      if (selectedCompanyId) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.tools.applications(selectedCompanyId) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.tools.connections(selectedCompanyId) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.apps.attention(selectedCompanyId) });
      }
      if (connectionIntentId) {
        if (onComplete) onComplete({ resolvedByCallback: true });
        else navigate(`/apps/${result.connection.id}/permissions?success=1`);
        return;
      }
      if (onComplete) onComplete({ connectionId: result.connection.id });
      else navigate(`/apps/${result.connection.id}/permissions?success=1`);
    },
    onError: (error, variables) => {
      if (activeManualOAuthAttemptRef.current !== variables.attemptId) return;
      setManualOAuthError(describeError(error).body);
    },
  });
  const manualCodeCompletionProp: ManualOAuthCodeCompletionProps | undefined = manualOAuthContext
    ? {
        state: manualOAuthContext.state,
        submitting: completeOAuthCodeMutation.isPending
          && completeOAuthCodeMutation.variables?.attemptId === manualOAuthContext.attemptId,
        error: manualOAuthError,
        onClearError: () => setManualOAuthError(null),
        onSubmit: (input) => {
          setManualOAuthError(null);
          completeOAuthCodeMutation.mutate({
            input,
            connectionId: manualOAuthContext.connectionId,
            state: manualOAuthContext.state,
            attemptId: manualOAuthContext.attemptId,
          });
        },
      }
    : undefined;
  const mutateOAuthStart = oauthStartMutation.mutate;
  const startOAuth = useCallback((connection: ToolConnection) => {
    trackFirstSignInDraft(connection);
    if (isGoogleWorkspaceUnifiedSlug(connection.config?.sourceTemplateKey) && !workspaceSelectionRef.current) {
      setWorkspaceConnection(connection);
      setWorkspaceConsent(() => () => {
        onPhaseChange?.("authorizing");
        reserveOAuthPopup();
        if (!connectionIntentId) beginDialogOAuthTracking(connection);
        mutateOAuthStart(connection);
      });
      return;
    }
    onPhaseChange?.("authorizing");
    reserveOAuthPopup();
    if (!connectionIntentId) beginDialogOAuthTracking(connection);
    mutateOAuthStart(connection);
  }, [mutateOAuthStart, onPhaseChange, reserveOAuthPopup, host, connectionIntentId, trackFirstSignInDraft, beginDialogOAuthTracking]);

  /**
   * Commit the Access step's agent reach for a connection. Shared by the
   * key-path finish and the OAuth redirect, so both routes through the wizard
   * apply the same selection.
   */
  const applyAccessInstalls = async (connectionId: string) => {
    // The task completion endpoint adds the requester atomically with resolution.
    if (connectionIntentId) return;
    const dedicatedIdentity = effectiveGrantKind === "agent";
    const installState = !dedicatedIdentity && installChoice === "all"
      ? { onAll: true, agentIds: new Set<string>() }
      : { onAll: false, agentIds: installAgentIds };
    const desired = installPayload(selectedCompanyId!, installState);
    await toolsApi.putConnectionInstalls(connectionId, desired);
  };

  const effectiveGrantKind =
    fixedGrantKind ??
    (selectedSetupMethod?.grantKinds && !selectedSetupMethod.grantKinds.includes(grantKind)
      ? defaultGrantKindFor(selectedSetupMethod, Boolean(requestedAgentId))
      : grantKind);
  const effectiveSubjectAgentId = effectiveGrantKind === "agent" ? ([...installAgentIds][0] ?? null) : null;
  // A dedicated agent identity is never "all agents": keep the picker on so
  // the connect request can name its one agent.
  useEffect(() => {
    if (effectiveGrantKind === "agent" && installChoice !== "specific") setInstallChoice("specific");
  }, [effectiveGrantKind, installChoice]);
  // A connected result (from the link probe or machine sign-in) goes straight to
  // review with every discovered action enabled by default.
  function acceptConnectedResult(result: ConnectToolAppResult) {
    genericDraftResume.clear();
    setLinkGuidance(null);
    setConnectResult(result);
    const defaults: Record<string, boolean> = {};
    for (const a of result.actions.readOnly) defaults[a.catalogEntryId] = true;
    for (const a of result.actions.canMakeChanges) defaults[a.catalogEntryId] = true;
    setEnabled(defaults);
    finishMutation.mutate({ result, enabled: defaults });
  }
  const acceptMachineSignInResult = acceptConnectedResult;

  const connectMutation = useMutation({
    mutationFn: async (entryOverride?: AppDefinition) => {
      if (requiredAgentId && !resumeConnectionId && !reconnectConnectionId
        && installChoice !== "all" && !installAgentIds.has(requiredAgentId)) {
        throw new Error("Include the requesting agent or choose all agents to continue this task.");
      }
      const connectEntry = entryOverride ?? entry;
      let result: ConnectToolAppResult;
      if (connectEntry) {
        const requestedGrantKind = effectiveGrantKind;
        const selectedMethod = availableToolConnectionMethod(
          connectEntry,
          connectionMethodKey || null,
        );
        const sheetIds = isGoogleSheetsRobotMethod(connectEntry, selectedMethod)
          ? parseGoogleSheetIds(googleSheetsLinks).ids
          : [];
        const trimmedGalleryName = galleryName.trim();
        const connectionName = connectionNameForGrantKind(
          trimmedGalleryName || connectEntry.name,
          requestedGrantKind,
        );
        const awsRole = awsRoleSetup.requestOptions(resumeConnectionId);
        result = await toolsApi.connectApp(selectedCompanyId!, {
          ...(awsRole.saveDraft ? { saveDraft: true } : {}),
          ...(isGoogleWorkspaceUnifiedSlug(connectEntry.slug) && workspaceSelectionRef.current ? { workspaceServices: workspaceSelectionRef.current } : {}),
          galleryKey: connectEntry.slug,
          ...(connectionMethodKey ? { connectionMethodKey } : {}),
          name: connectionName,
          credentialSource,
          ...(credentialSource === "paperclip_vault" ? { credentialValues: credentials } : {}),
          ...(selectedMethod?.settingsSchema ? { settings: pluginSettings } : {}),
          ...(credentialSource === "vercel_connect"
            ? { vercelConnect: { connector: vercelConnector.trim() } }
            : {}),
          ...(curatedOAuthClientId.trim()
            ? {
                oauthClient: {
                  clientId: curatedOAuthClientId.trim(),
                  ...(curatedOAuthClientSecret ? { clientSecret: curatedOAuthClientSecret } : {}),
                },
              }
            : {}),
          configValues: isGoogleSheetsRobotMethod(connectEntry, selectedMethod)
            ? { allowedSpreadsheetIds: sheetIds }
            : awsRole.configValues
              ? { ...configValues, ...awsRole.configValues }
              : Object.keys(configValues).length > 0
                ? configValues
                : undefined,
          applicationId: prefill.applicationId,
          ...((resumeConnectionId ?? customerClientResumeRef.current ?? awsRole.resumeConnectionId)
            ? { resumeConnectionId: resumeConnectionId ?? customerClientResumeRef.current ?? awsRole.resumeConnectionId! }
            : reconnectConnectionId ? { reconnectConnectionId } : {}),
          ...(requestedGrantKind !== "organization" ? { grantKind: requestedGrantKind } : {}),
          ...(requestedGrantKind === "agent" ? { subjectAgentId: [...installAgentIds][0] } : {}),
        });
        customerClientResumeRef.current = null;
      } else {
        const genericPayload = genericConnectPayload({
          link: linkUrl,
          name: linkName,
          authMode: linkAuthMode,
          needsKey: linkNeedsKey,
          keyValue: linkKey,
          headers: linkHeaders,
          oauthClientId: linkOAuthClientId,
          oauthClientSecret: linkOAuthClientSecret,
        });
        const connectionName = connectionNameForGrantKind(
          genericPayload.name ?? defaultGenericMcpName(linkUrl) ?? "Custom app",
          effectiveGrantKind,
        );
        const genericResumeId = genericDraftResume.resolve({
          resumeConnectionId,
          reconnectConnectionId,
          linkUrl,
          companyId: selectedCompanyId,
          grantKind: effectiveGrantKind,
          subjectAgentId: effectiveSubjectAgentId,
        });
        result = await toolsApi.connectApp(selectedCompanyId!, {
          ...genericPayload,
          ...(genericResumeId
            ? { resumeConnectionId: genericResumeId }
            : reconnectConnectionId
              ? { reconnectConnectionId }
              : {}),
          // Zapier issues a credential-bearing URL, so its branded setup keeps
          // the compact pasted-URL step. It is still a curated app, though: the
          // gallery identity must reach the server or Browse can only see a
          // generic `link` application after setup succeeds.
          ...(zapierSource || linkMatchedEntry?.slug === "zapier"
            ? {
                galleryKey: "zapier",
                connectionMethodKey: "generated-url",
              }
            : {}),
          name: connectionName,
          applicationId: prefill.applicationId,
          ...(effectiveGrantKind !== "organization" ? { grantKind: effectiveGrantKind } : {}),
          ...(effectiveGrantKind === "agent" ? { subjectAgentId: [...installAgentIds][0] } : {}),
        });
      }
      // A resumable draft already owns its identity and install reach. Replacing
      // those choices with this page's defaults would turn "finish setup" into a
      // silent access change. Fresh connections still persist the Access step
      // before the browser leaves Paperclip.
      if (result.auth?.kind === "oauth" && !resumeConnectionId && !reconnectConnectionId) {
        await applyAccessInstalls(result.connectionId);
      }
      return result;
    },
    onSuccess: (result) => {
      if (result.auth?.kind === "oauth") {
        setConnectResult(result);
        // The mutation saves the Access selection before this callback opens
        // the provider, so the authorization handoff cannot outrun agent reach.
        // Discovery worked but this authorization server insists on a client the
        // operator registers themselves. Keep the draft and ask for it in place
        // rather than sending them back to the start.
        if (result.auth.manualClientRequired) {
          oauthPopupRef.current?.close();
          oauthPopupRef.current = null;
          if (!entry && linkUrl && result.connection.status === "draft") {
            genericDraftResume.remember(result.connectionId, {
              linkUrl,
              companyId: selectedCompanyId,
              grantKind: grantKindFromConnection(result.connection),
              subjectAgentId: configuredAgentIdentity(result.connection) ?? effectiveSubjectAgentId,
            });
          }
          const guidance = genericConnectGuidance("oauth_manual_client_required", null);
          applyGenericConnectGuidance(
            result.auth.manualClientReason ? { ...guidance, body: result.auth.manualClientReason } : guidance,
          );
          return;
        }
        genericDraftResume.clear();
        setOAuthPhase("starting");
        setGenericOAuthPending(!entry);
        const startUrl = result.auth.startUrl?.trim();
        if (startUrl && !connectionIntentId) {
          trackFirstSignInDraft(result.connection);
          beginDialogOAuthTracking(result.connection);
          void prepareAndOpenOAuth({
            connectionId: result.connection.id,
            authorizationUrl: startUrl,
            handoff: result.auth.handoff,
          });
        } else startOAuth(result.connection);
        return;
      }
      oauthPopupRef.current?.close();
      oauthPopupRef.current = null;
      if (awsRoleSetup.acceptResult(result)) return;
      acceptConnectedResult(result);
    },
    onError: (error) => {
      oauthPopupRef.current?.close();
      oauthPopupRef.current = null;
      if (awsRoleSetup.acceptError(error)) return;
      if (isGoogleWorkspaceUnifiedSlug(entry?.slug)) workspaceSelectionRef.current = null;
      if (automaticOAuthEntry) {
        setOAuthPhase("error");
        onPhaseChange?.("needs_retry");
        setOAuthError(oauthStartFailureMessage(error, describeError(error).body));
        return;
      }
      // The generic URL path explains the specific corrective action inline,
      // beside the fields the operator has to change. A toast can't do that, and
      // for a pasted address "check your key" is usually the wrong advice.
      if (!entry && linkUrl) {
        const { code, providerError, upstreamStatus, connectionId } = readOAuthApiErrorDetails(error);
        if (errorStatus(error) === 404 || code === "connection_setup_not_incomplete") {
          genericDraftResume.clear();
        } else if (connectionId) {
          genericDraftResume.remember(connectionId, {
            linkUrl,
            companyId: selectedCompanyId,
            grantKind: effectiveGrantKind,
            subjectAgentId: effectiveSubjectAgentId,
          });
        }
        const guidance = genericConnectGuidance(code, describeError(error).body, { providerError, upstreamStatus });
        applyGenericConnectGuidance(guidance);
        return;
      }
      pushToast({
        title: "Couldn’t connect",
        body: describeError(error).body,
        tone: "error",
      });
    },
  });
  const mutateConnect = connectMutation.mutate;
  const connectApp = useCallback((entryOverride?: AppDefinition) => {
    const connectEntry = entryOverride ?? entry;
    const method = connectEntry
      ? availableToolConnectionMethod(connectEntry, connectionMethodKey || null)
      : null;
    if (awsRoleSetup.openForReconnect()) return;
    if (isGoogleWorkspaceUnifiedSlug(connectEntry?.slug) && !workspaceSelectionRef.current) {
      setWorkspaceConnection(identityConnection ?? undefined);
      setWorkspaceConsent(() => () => {
        reserveOAuthPopup();
        mutateConnect(entryOverride);
      });
      return;
    }
    if (method?.auth === "oauth" || (!connectEntry && !zapierSource && (linkAuthMode === "auto" || linkAuthMode === "oauth"))) {
      reserveOAuthPopup();
    }
    mutateConnect(entryOverride);
  }, [awsRoleSetup, connectionMethodKey, entry, identityConnection, linkAuthMode, zapierSource, mutateConnect, reserveOAuthPopup]);

  useEffect(() => {
    if (!requestedAppKey || galleryQuery.isLoading || !galleryQuery.data) return;

    if ((resumeConnectionId || reconnectConnectionId) && (
      !connectionsQuery.isFetchedAfterMount
      || !applicationsQuery.isFetchedAfterMount
    )) return;

    // A resume URL is only a recovery route. Invalid or cross-provider drafts
    // must remain on the blocked recovery screen instead of falling through to
    // fresh setup for a hidden provider.
    if (
      resumeConnectionId
      && routeStage === "complete"
      && resumeConnection?.status === "active"
      && completedResumeConnectionId !== resumeConnectionId
      && resumeSourceMatches
    ) {
      navigate(`/apps/${resumeConnection.id}/permissions`, { replace: true });
      return;
    }
    if (resumeConnectionId && !resumeSourceMatches) return;

    const requestedEntry = requestedConnectionEntry({
      requestedAppKey,
      galleryApps: galleryQuery.data.apps,
      reconnectConnection,
      resumeConnection,
      resumeApplication,
      completedResumeConnectionId,
      applications: applicationsQuery.data?.applications ?? [],
    });
    const requestedEntryAdvertisesManagedConnector = Boolean(
      requestedEntry?.methods.some(connectionMethodUsesManagedConnector),
    );
    // The enrollment lookup decides whether a hidden managed method means
    // "enroll this instance" or "that Cloud profile is unavailable here".
    // Preserve managed sign-in intent in both cases; the setup screen explains
    // unavailable profiles rather than downgrading to a credential form.
    if (
      requestedDefinitionUsesManagedConnector
      && !requestedEntryAdvertisesManagedConnector
      && connectorEnrollmentQuery.isLoading
    ) return;
    const methods = connectionMethodsForCredentialSource(requestedEntry, credentialSource);
    const requestedAi = aiConnection ?? (reconnectConnection?.connectionPurpose === "ai"
      ? aiConnectionMetadataSchema.safeParse(reconnectConnection.config?.ai).data
      : undefined);
    const explicitMethod = methods.find(candidate => requestedAi
      ? candidate.ai?.provider === requestedAi.provider && (!("mode" in requestedAi) || requestedAi.mode !== "responsible_user") && candidate.ai.method === requestedAi.method
      : candidate.key === requestedMethodKey);
    const initialMethod = explicitMethod ?? (
      requestedDefinitionUsesManagedConnector
        && !requestedEntryAdvertisesManagedConnector
        ? recommendedManagedConnectorMethod(fullRequestedDefinition)
        : null
    ) ?? recommendedSetupConnectionMethod(methods);
    const method = methods.length === 1 ? methods[0]! : null;
    const automaticOAuth = credentialSource === "paperclip_vault" && Boolean(automaticOAuthMethod(requestedEntry));
    const vercelUnavailable = isVercelConnectUnavailable({
      credentialSource,
      available: galleryQuery.data.credentialSources?.vercelConnect.available === true,
      retainedReconnectMatches: Boolean(reconnectConnectionId && reconnectSourceMatches),
    });
    const unsupportedOAuth = methods.length === 1
      && method?.auth === "oauth"
      && !connectionMethodSupportsAutomaticOAuth(method)
      && !connectionMethodAcceptsCustomerOAuthClient(method);
    const definitionUnavailable = isConnectionDefinitionUnavailable({
      available: requestedEntry?.availability?.available,
      reconnectConnectionId,
      reconnectSourceMatches,
    });
    const setupResolution = requestedConnectionSetupResolution({
      reconnectConnectionId,
      hasRequestedEntry: Boolean(requestedEntry),
      supportedMethodCount: methods.length,
      unsupportedOAuth,
      vercelUnavailable,
      definitionUnavailable,
    });
    if (setupResolution !== "ready") {
      setEntry(null);
      setStep("gallery");
      if (setupResolution === "reconnect_unavailable" && reconnectConnectionId) {
        setUnavailableReconnectId(reconnectConnectionId);
        return;
      }
      navigate(withConnectionIntent(
        credentialSource === "vercel_connect" ? vercelConnectSourceHref() : "/apps/connect",
        connectionIntentId,
      ), { replace: true });
      return;
    }
    setUnavailableReconnectId(null);
    if (!requestedEntry) return;

    if (entry?.slug !== requestedEntry.slug) {
      setEntry(requestedEntry);
      setGalleryName(requestedEntry.name);
      setLinkUrl("");
      setLinkName("");
      setLinkNeedsKey(false);
      setLinkKey("");
      setCredentials({});
      setCuratedOAuthClientId("");
      setCuratedOAuthClientSecret("");
      setVercelConnector("");
      setConnectionMethodKey(initialMethod?.key ?? "");
      setConfigValues(defaultMethodConfig(initialMethod));
      setGoogleSheetsLinks("");
      setGoogleSheetsError(null);
      setConnectResult(null);
      const matchingEnrollmentAccess = restoredEnrollmentAccess?.companyId === selectedCompanyId
        ? restoredEnrollmentAccess
        : null;
      setGrantKind(reconnectGrantKind ?? matchingEnrollmentAccess?.grantKind ?? defaultGrantKindFor(initialMethod, Boolean(requestedAgentId), requestedEntry.slug));
      setInstallAgentIds(new Set(
        matchingEnrollmentAccess?.agentIds ?? (requestedAgentId ? [requestedAgentId] : []),
      ));
      setInstallChoice(matchingEnrollmentAccess?.installChoice ?? defaultInstallChoiceFor(initialMethod, requestedAgentId));
      // Route/service selection initializes the wizard once. Later renders must
      // preserve the user's current step in both hosts instead of snapping back
      // to Access after they continue.
      setStep(requestedConnectionInitialStep({
        requestedAppKey,
        routeStage,
        resumeConnectionId,
        hasPrefilledLink: Boolean(prefill.link),
        zapierSource,
      }));
    } else if (entryAdvertisesManagedConnector !== requestedEntryAdvertisesManagedConnector) {
      // A capability refresh must replace the stale gallery entry as well as
      // its method, while preserving the chosen audience and wizard step.
      setEntry(requestedEntry);
      setConnectionMethodKey(initialMethod?.key ?? "");
      setConfigValues(defaultMethodConfig(initialMethod));
    }

    if (automaticOAuth && (
      !applicationsQuery.isFetchedAfterMount ||
      !connectionsQuery.isFetchedAfterMount
    )) return;
    if (automaticOAuth && directOAuthRetryingRef.current) return;
    if (automaticOAuth && (applicationsView.kind === "error" || connectionsView.kind === "error")) {
      setOAuthPhase("error");
      setOAuthError("Paperclip couldn’t check for an existing connection. Try again.");
      setStep("key");
      return;
    }
  }, [
    aiConnection,
    requestedMethodKey,
    applicationsView.kind,
    applicationsQuery.isFetchedAfterMount,
    applicationsQuery.data,
    connectionsView.kind,
    connectionsQuery.isFetchedAfterMount,
    connectorEnrollmentQuery.data?.configured,
    connectorEnrollmentQuery.isLoading,
    connectionMethodKey,
    credentialSource,
    entry?.slug,
    entryAdvertisesManagedConnector,
    galleryQuery.data,
    galleryQuery.isLoading,
    navigate,
    reconnectGrantKind,
    reconnectConnection,
    reconnectConnectionId,
    reconnectSourceMatches,
    resumeConnection,
    resumeApplication,
    resumeSourceMatches,
    completedResumeConnectionId,
    completedRouteResumeConnectionId,
    routeStage,
    resumeConnectionId,
    fullRequestedDefinition,
    requestedAppKey,
    requestedAgentId,
    restoredEnrollmentAccess,
    routeStage,
    zapierSource,
  ]);

  // Resume the exact method and non-secret provider configuration that the
  // interrupted draft already chose. Secrets are intentionally never read back
  // into the browser; credential-based methods ask for a replacement value.
  useEffect(() => {
    hydratedResumeConnectionIdRef.current = null;
    setHydratedResumeConnectionId(null);
  }, [resumeConnectionId]);

  useEffect(() => {
    const savedConnection = resumeConnection ?? reconnectConnection;
    if (
      !savedConnection
      || requestedAppKey
      || !byo
      || savedConnection.transport !== "mcp_remote"
      || hydratedResumeConnectionIdRef.current === savedConnection.id
    ) return;
    const savedUrl = savedConnection.config?.url
      ?? savedConnection.transportConfig?.url
      ?? savedConnection.config?.endpoint
      ?? savedConnection.transportConfig?.endpoint
      ?? savedConnection.config?.remoteUrl
      ?? savedConnection.transportConfig?.remoteUrl;
    if (typeof savedUrl === "string" && /^https?:\/\//i.test(savedUrl.trim())) {
      setLinkUrl(savedUrl.trim());
    }
    if (savedConnection.name?.trim()) {
      setLinkName(savedConnection.name.trim());
      linkNameEditedRef.current = true;
    }
    const hasCustomHeaderRefs = (savedConnection.credentialRefs ?? []).some(
      (ref) => ref.placement === "header" && ref.key?.toLowerCase() !== "authorization",
    );
    const shouldPrefillExplicitAuth = editAuthRequested || savedConnection.status === "draft";
    const mappedAuth: GenericMcpAuthMode = savedConnection.authKind === "oauth"
      ? "oauth"
      : shouldPrefillExplicitAuth && hasCustomHeaderRefs
        ? "custom_headers"
        : shouldPrefillExplicitAuth && savedConnection.authKind === "api_key"
          ? "bearer"
          : shouldPrefillExplicitAuth && savedConnection.authKind === "none"
            ? "none"
            : "auto";
    setLinkAuthMode(mappedAuth);
    linkAuthManuallyChangedRef.current = mappedAuth !== "auto";
    const oauthRecord = savedConnection.config?.oauth && typeof savedConnection.config.oauth === "object"
      ? (savedConnection.config.oauth as { clientId?: unknown; clientRegistrationSource?: unknown })
      : null;
    if (oauthRecord?.clientRegistrationSource === "manual" && typeof oauthRecord.clientId === "string") {
      setLinkOAuthClientId(oauthRecord.clientId);
    }
    setGrantKind(grantKindFromConnection(savedConnection));
    if (editAuthRequested) setLinkAdvancedOpen(true);
    setStep("key");
    hydratedResumeConnectionIdRef.current = savedConnection.id;
    setHydratedResumeConnectionId(savedConnection.id);
  }, [byo, editAuthRequested, reconnectConnection, requestedAppKey, resumeConnection]);

  // Read-only background probe for pasted custom MCP URLs: detects OAuth,
  // manual OAuth client requirements, bearer keys, or open servers upfront
  // without writing any draft rows or triggering dynamic client registration.
  useEffect(() => {
    const trimmedLink = linkUrl.trim();
    const isValidHttpUrl = (() => {
      if (!trimmedLink) return false;
      try {
        const parsed = new URL(trimmedLink);
        return (parsed.protocol === "https:" || parsed.protocol === "http:") && Boolean(parsed.hostname);
      } catch {
        return false;
      }
    })();
    if (
      step !== "key"
      || entry
      || zapierSource
      || !isValidHttpUrl
      || !selectedCompanyId
      || typeof toolsApi.probeGenericMcp !== "function"
    ) {
      setLinkProbing(false);
      return;
    }
    let cancelled = false;
    setLinkProbing(true);
    setLinkProbeResult(null);
    void toolsApi
      .probeGenericMcp(selectedCompanyId, { link: trimmedLink })
      .then((result) => {
        if (cancelled || !result) return;
        setLinkProbeResult(result);
        if (probeGuidanceActiveRef.current) {
          probeGuidanceActiveRef.current = false;
          setLinkGuidance(null);
        }
        if (result.suggestedName && !linkNameEditedRef.current) {
          setLinkName(result.suggestedName);
        }
        if (!linkAuthManuallyChangedRef.current) {
          if (result.detectedAuth === "bearer") {
            setLinkNeedsKey(true);
          } else if (result.detectedAuth === "oauth_manual") {
            probeGuidanceActiveRef.current = true;
            applyGenericConnectGuidance(genericConnectGuidance("oauth_manual_client_required", null));
          }
        }
      })
      .catch((error) => {
        if (cancelled) return;
        const { code, providerError, upstreamStatus } = readOAuthApiErrorDetails(error);
        const guidance = genericConnectGuidance(code, describeError(error).body, { providerError, upstreamStatus });
        setLinkGuidance((current) => {
          if (current) return current;
          probeGuidanceActiveRef.current = true;
          return guidance;
        });
      })
      .finally(() => {
        if (!cancelled) setLinkProbing(false);
      });
    return () => {
      cancelled = true;
    };
  }, [entry, linkUrl, selectedCompanyId, step, zapierSource]);

  useEffect(() => {
    const savedConnection = resumeConnection ?? reconnectConnection;
    if (
      !savedConnection
      || !entry
      || hydratedResumeConnectionIdRef.current === savedConnection.id
    ) return;
    const storedConfig = connectionInstructionsConfig(savedConnection);
    const storedSource = typeof storedConfig.sourceTemplateKey === "string"
      ? storedConfig.sourceTemplateKey
      : null;
    if (storedSource && storedSource !== entry.slug) return;

    const storedMethodKey = typeof storedConfig.connectionMethodKey === "string"
      ? storedConfig.connectionMethodKey
      : null;
    const resumedMethod = storedMethodKey
      ? connectionMethodsForCredentialSource(entry, credentialSource).find(
          (candidate) => candidate.key === storedMethodKey,
        ) ?? null
      : null;
    setGalleryName(savedConnection.name || entry.name);
    if (resumedMethod) {
      setConnectionMethodKey(resumedMethod.key);
      const storedMethodConfig = storedConfig.methodConfig && typeof storedConfig.methodConfig === "object"
        ? storedConfig.methodConfig as Record<string, unknown>
        : {};
      setConfigValues({
        ...defaultMethodConfig(resumedMethod),
        ...Object.fromEntries(
          Object.entries(storedMethodConfig).filter(
            (entry): entry is [string, string | boolean] =>
              typeof entry[1] === "string" || typeof entry[1] === "boolean",
          ),
        ),
      });
      // A plugin connector's saved settings come back for resume and reconnect.
      if (resumedMethod.settingsSchema && storedConfig.settings && typeof storedConfig.settings === "object" && !Array.isArray(storedConfig.settings)) {
        setPluginSettings(storedConfig.settings as Record<string, unknown>);
      }
    }
    const storedOAuth = storedConfig.oauth && typeof storedConfig.oauth === "object"
      ? storedConfig.oauth as Record<string, unknown>
      : null;
    // Only an operator-owned client belongs in the editable Advanced fields.
    // Rehydrating a DCR/CIMD client id there would submit it as customer-owned
    // and corrupt the automatic registration's provenance on the next click.
    if (
      storedOAuth?.clientRegistrationSource === "manual"
      && typeof storedOAuth.clientId === "string"
    ) {
      setCuratedOAuthClientId(storedOAuth.clientId);
    }
    // A draft exists only after the first half of setup has been saved. Resume
    // at the credential/provider checkpoint instead of asking for identity and
    // agent reach again. Automatic OAuth renders the dedicated one-action
    // screen; configured methods render their saved setup form with secrets
    // intentionally blank.
    if (oauthCallbackOutcome === "failed" || oauthCallbackOutcome === "denied") {
      setOAuthPhase("error");
      setOAuthError(oauthCallbackErrorMessage(oauthCallbackOutcome, oauthCallbackCode, oauthCallbackProviderError));
    } else {
      setOAuthPhase("entry");
      setOAuthError(null);
    }
    setStep("key");
    hydratedResumeConnectionIdRef.current = savedConnection.id;
    setHydratedResumeConnectionId(savedConnection.id);
  }, [credentialSource, entry, oauthCallbackCode, oauthCallbackOutcome, oauthCallbackProviderError, resumeConnection, reconnectConnection]);

  /**
   * Commit the connection: action defaults, agent reach, and installs.
   *
   * Takes the connect result and the enabled set as arguments rather than
   * reading them from state. The Access step removed the separate who/install
   * screens, so this now runs in the same tick as the `setConnectResult` /
   * `setEnabled` that precede it, where that state has not been applied yet.
   */
  const finishMutation = useMutation({
    mutationFn: async (input: { result: ConnectToolAppResult; enabled: Record<string, boolean> }) => {
      const { result: connected, enabled: enabledMap } = input;
      const enabledIds = withoutUnavailableActions(
        Object.entries(enabledMap).filter(([, on]) => on).map(([id]) => id),
        connected.catalog,
      );
      const askFirstIds = askFirstCatalogEntryIdsFor(
        connected,
        (catalogEntryId) => enabledIds.includes(catalogEntryId),
      );
      if (requiredAgentId && installChoice !== "all" && !installAgentIds.has(requiredAgentId)) {
        throw new Error("Include the requesting agent or choose all agents to continue this task.");
      }
      // The Access step asks one question about agent reach, so profile access
      // and installs are committed to the same target set instead of drifting
      // apart behind two separate wizard screens.
      const selection: AppAccessSelection = installChoice === "all" && effectiveGrantKind !== "agent"
        ? "all_agents"
        : { agentIds: Array.from(installAgentIds) };
      const preservingSavedAccess = Boolean(
        connected.connection.config?.mcpPreserveAccess === true
        || (
          editAuthRequested
          && reconnectConnection
          && reconnectConnection.status !== "archived"
          && reconnectConnection.firstSignInPending !== true
        ),
      );
      const finished = await toolsApi.finishApp(selectedCompanyId!, connected.connectionId, {
        enabledCatalogEntryIds: enabledIds,
        askFirstCatalogEntryIds: askFirstIds,
        access: selection,
        ...(requestedAgentId || preservingSavedAccess ? { preserveExistingAccess: true } : {}),
      });
      if (!preservingSavedAccess) {
        await applyAccessInstalls(connected.connectionId);
      }
      return finished;
    },
    onSuccess: async (_finished, input) => {
      if (resumeConnectionId && input.result.connectionId === resumeConnectionId) {
        setCompletedResumeConnectionId(resumeConnectionId);
      }
      await queryClient.invalidateQueries({ queryKey: ["tools"] });
      await queryClient.invalidateQueries({ queryKey: queryKeys.apps.attention(selectedCompanyId!) });
      setAppStep("success");
      onComplete?.({ connectionId: input.result.connectionId });
    },
    onError: (error) => {
      // Creation must feel transactional: a failed commit returns the operator
      // to the connect screen with their identity and agent selections intact
      // rather than stranding them on a half-made connection.
      setAppStep("key");
      pushToast({
        title: "Couldn’t finish setup",
        body: describeError(error).body,
        tone: "error",
      });
    },
  });

  if (!selectedCompanyId) {
    return <div className="p-6 text-sm text-muted-foreground">Select an organization to connect apps.</div>;
  }

  if (
    (resumeConnectionId || reconnectConnectionId)
    && (connectionsView.kind === "error" || applicationsView.kind === "error")
  ) {
    return (
      <div className="mx-auto max-w-xl rounded-xl border border-border bg-card p-6">
        <h2 className="text-lg font-semibold text-foreground">Couldn’t load connection setup</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          Paperclip couldn’t check the retained connection. The retained connection was not changed.
        </p>
        <div className="mt-5 flex flex-wrap gap-2">
          <Button
            type="button"
            onClick={async () => {
              const [connectionsResult, applicationsResult] = await Promise.all([
                connectionsQuery.refetch(),
                applicationsQuery.refetch(),
              ]);
              if (connectionsResult.isSuccess && applicationsResult.isSuccess) {
                setOAuthError(null);
                setOAuthPhase("entry");
              }
            }}
          >
            Try again
          </Button>
          <Button type="button" variant="outline" onClick={() => navigate("/apps")}>
            Back to apps
          </Button>
        </div>
      </div>
    );
  }

  // An outage before the retained connection has loaded is not a missing
  // connection: keep the placeholder until the server is back.
  if (
    (resumeConnectionId || reconnectConnectionId)
    && [connectionsView, applicationsView, galleryView].some((view) => view.kind === "reconnecting")
  ) {
    return (
      <div className="mx-auto max-w-xl space-y-4" aria-label={resumeConnectionId ? "Loading saved connection setup" : "Loading retained connection setup"}>
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-40 w-full rounded-xl" />
      </div>
    );
  }

  if (resumeConnectionId && connectionsQuery.isFetchedAfterMount && !resumeConnection) {
    return (
      <div className="mx-auto max-w-xl rounded-xl border border-border bg-card p-6">
        <h2 className="text-lg font-semibold text-foreground">This setup can’t be resumed</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          The saved connection no longer exists or is not available to this organization.
        </p>
        <Button type="button" variant="outline" className="mt-5" onClick={() => navigate("/apps")}>
          Back to apps
        </Button>
      </div>
    );
  }

  if (
    resumeConnectionId
    && connectionsQuery.isFetchedAfterMount
    && applicationsQuery.isFetchedAfterMount
    && resumeConnection
    && !resumeSourceMatches
  ) {
    return (
      <div className="mx-auto max-w-xl rounded-xl border border-border bg-card p-6">
        <h2 className="text-lg font-semibold text-foreground">This setup can’t be resumed</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          This saved draft does not match the requested provider. The connection was not changed.
        </p>
        <Button type="button" variant="outline" className="mt-5" onClick={() => navigate("/apps")}>
          Back to apps
        </Button>
      </div>
    );
  }

  if (
    reconnectConnectionId
    && connectionsQuery.isFetchedAfterMount
    && applicationsQuery.isFetchedAfterMount
    && (!reconnectConnection || !reconnectSourceMatches)
  ) {
    return (
      <div className="mx-auto max-w-xl rounded-xl border border-border bg-card p-6">
        <h2 className="text-lg font-semibold text-foreground">This connection can’t be reconnected</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          {!reconnectConnection
            ? "The retained connection no longer exists or is not available to this organization."
            : "This reconnect link does not match the retained connection's provider."}
        </p>
        <Button type="button" variant="outline" className="mt-5" onClick={() => navigate("/apps")}>
          Back to apps
        </Button>
      </div>
    );
  }

  if ((resumeConnectionId || reconnectConnectionId) && galleryView.kind === "error") {
    return (
      <div className="mx-auto max-w-xl rounded-xl border border-border bg-card p-6">
        <h2 className="text-lg font-semibold text-foreground">Couldn’t load connection setup</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          Paperclip couldn’t load the provider details needed to restore this connection. The retained connection was not changed.
        </p>
        <div className="mt-5 flex flex-wrap gap-2">
          <Button type="button" onClick={galleryView.retry} disabled={galleryView.isFetching}>
            Try again
          </Button>
          <Button type="button" variant="outline" onClick={() => navigate("/apps")}>
            Back to apps
          </Button>
        </div>
      </div>
    );
  }

  if (reconnectConnectionId && unavailableReconnectId === reconnectConnectionId) {
    return (
      <div className="mx-auto max-w-xl rounded-xl border border-border bg-card p-6">
        <h2 className="text-lg font-semibold text-foreground">This connection can’t be reconnected</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          Paperclip no longer has a supported setup method for this retained connection. The retained connection was not changed.
        </p>
        <Button type="button" variant="outline" className="mt-5" onClick={() => navigate("/apps")}>
          Back to apps
        </Button>
      </div>
    );
  }

  if (resumeConnectionId && (
    !connectionsQuery.isFetchedAfterMount
    || galleryQuery.isLoading
    || (Boolean(requestedAppKey) && !entry)
    || hydratedResumeConnectionId !== resumeConnection?.id
  )) {
    return (
      <div className="mx-auto max-w-xl space-y-4" aria-label="Loading saved connection setup">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-40 w-full rounded-xl" />
      </div>
    );
  }

  if (reconnectConnectionId && (
    !connectionsQuery.isFetchedAfterMount
    || !applicationsQuery.isFetchedAfterMount
    || galleryQuery.isLoading
    || Boolean(requestedAppKey && !entry)
  )) {
    return (
      <div className="mx-auto max-w-xl space-y-4" aria-label="Loading retained connection setup">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-40 w-full rounded-xl" />
      </div>
    );
  }

  if (showConnectionChoice && onUseExisting) {
    return (
      <div className="max-w-5xl" data-testid="connection-existing-choice">
        <div className="mb-6">
          <h1 className="text-2xl font-bold tracking-tight">
            Use an existing {requestedAppKey ? "connection" : "app connection"}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Reuse a connection without changing who already has access, or connect a new one.
          </p>
        </div>
        <ConnectionChoiceList
          choices={existingConnections.map((connection) => ({
            id: connection.id, name: connection.name,
            description: connection.status === "active" && connection.enabled ? "Ready to use" : "Setup needs attention",
          }))}
          pendingId={existingConnectionPendingId}
          onSelect={async (id) => {
            setExistingConnectionPendingId(id);
            setExistingConnectionError(null);
            try { await onUseExisting(id); }
            catch (error) {
              setExistingConnectionError(describeError(error).body);
              setExistingConnectionPendingId(null);
            }
          }}
        />
        {existingConnectionError ? (
          <InlineBanner tone="danger" className="mt-4">{existingConnectionError}</InlineBanner>
        ) : null}
        <div className="mt-5 flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={() => setShowConnectionChoice(false)}>
            {configuredConnection ? "Review connection setup" : "Connect new"}
          </Button>
          {onCancel ? <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button> : null}
        </div>
      </div>
    );
  }

  const credentialSourceMethods = connectionMethodsForCredentialSource(entry, credentialSource);
  const changeConnectionMethod = (nextMethod: ConnectionMethodDef | null) => {
    setConnectionMethodKey(nextMethod?.key ?? "");
    setOAuthError(null);
    setAuthorizationFallbackUrl(null);
    // Capability/auth changes must not broaden the audience selected
    // on Access (including choices restored after Cloud enrollment).
    if (
      !reconnectGrantKind
      && nextMethod?.grantKinds
      && !nextMethod.grantKinds.includes(grantKind)
    ) {
      setGrantKind(defaultGrantKindFor(nextMethod, Boolean(requestedAgentId), entry?.slug));
    }
    setCredentials({});
    setCuratedOAuthClientId("");
    setCuratedOAuthClientSecret("");
    setVercelConnector("");
    setConfigValues(defaultMethodConfig(nextMethod));
    setPluginSettings({});
  };
  const setupCredentialSourceMethods = preEnrollmentManagedMethod
    ? [preEnrollmentManagedMethod]
    : credentialSourceMethods;

  // The stated default's identity line only makes sense when there *is* a
  // credential, so it reads the selected method's auth kind.
  const accessStepMethod = entry
    ? (connectionMethodKey
        ? setupCredentialSourceMethods.find((m) => m.key === connectionMethodKey) ?? null
        : setupCredentialSourceMethods[0] ?? null)
    : null;
  const accessStepAuthKind: ToolConnectionAuthKind = entry
    ? accessStepMethod?.auth ?? "none"
    : linkAuthMode === "none"
      ? "none"
      : linkAuthMode === "oauth"
        ? "oauth"
        : "api_key";
  // PAP-659 C0: the resolved default is stated, not asked. `Change` opens the
  // same controls the deleted Access step owned, inline and never blocking.
  // Reconnecting a signed-in account keeps its agent; any other dedicated
  // agent identity must name exactly one agent before it can connect.
  const preservesAgentAccess = Boolean((automaticOAuthEntry && (resumableOAuthConnection || reconnectConnection)) || reconnectConnection?.connectionPurpose === "ai");
  const dedicatedAgentMissing = effectiveGrantKind === "agent" && !requestedAgentId && !preservesAgentAccess && installAgentIds.size !== 1;
  const renderConnectionDefaults = step === "key" ? (
    (extra?: ReactNode, forceOpen?: boolean) => (
    <>
    <ConnectionAccessDefaults
      key="connection-defaults"
      extra={extra}
      forceOpen={forceOpen || dedicatedAgentMissing}
      companyId={selectedCompanyId}
      sentence={connectionDefaultSummarySentence({
        grantKind: effectiveGrantKind,
        authKind: accessStepAuthKind,
        installChoice,
        installCount: installAgentIds.size,
        lockedAgentId: requestedAgentId ?? null,
        preserveAgentAccess: Boolean(automaticOAuthEntry && (resumableOAuthConnection || reconnectConnection)),
      })}
      notice={[
        galleryQuery.data?.capabilities?.canCreateOrganizationGrant === false
          ? galleryQuery.data.capabilities.organizationGrantReason
            ?? "Only a connection manager can share this credential with the organization."
          : null,
        galleryQuery.data?.capabilities?.canSetCompanyInstall === false
          ? galleryQuery.data.capabilities.companyInstallReason
            ?? "Only someone who can configure this connection can give every agent access."
          : null,
        requestedAgentId ? "This task grants access only to the agent that asked for it." : null,
        requiredAgentId ? "Include the requesting agent when choosing specific agents." : null,
      ].filter((reason): reason is string => Boolean(reason))}
      authKind={accessStepAuthKind}
      grantKinds={fixedGrantKind ? [fixedGrantKind] : accessStepMethod?.grantKinds}
      grantKind={effectiveGrantKind}
      setGrantKind={setGrantKind}
      installChoice={installChoice}
      setInstallChoice={setInstallChoice}
      installAgentIds={installAgentIds}
      setInstallAgentIds={setInstallAgentIds}
      lockedAgentId={requestedAgentId}
      capabilities={galleryQuery.data?.capabilities}
      githubIdentity={entry?.slug === "github" || entry?.slug === "github-copilot"}
      identityLoading={Boolean(automaticOAuthEntry) && directOAuthLookupPending}
      preserveAgentAccess={preservesAgentAccess}
      disabled={connectMutation.isPending || oauthStartMutation.isPending}
    />
    {additionalSettings && <div className="mt-6">{additionalSettings}</div>}
    </>
    )
  ) : null;
  // A provider can advertise registration and still refuse this deployment's
  // callback. When the method also accepts an
  // operator's own OAuth client, that client is the recovery path, so it sits
  // in the same Advanced panel and opens itself once sign-in has failed.
  const automaticCustomerClientMethod = automaticOAuthEntry
    && entryAutomaticOAuthMethod
    && connectionMethodAcceptsCustomerOAuthClient(entryAutomaticOAuthMethod)
    ? entryAutomaticOAuthMethod
    : null;
  const automaticCustomerClientFields = automaticCustomerClientMethod && automaticOAuthEntry ? (
    <OAuthClientFields
      entry={automaticOAuthEntry}
      method={automaticCustomerClientMethod}
      callbackUrl={callbackUrlForSetup}
      clientId={curatedOAuthClientId}
      onClientIdChange={setCuratedOAuthClientId}
      clientSecret={curatedOAuthClientSecret}
      onClientSecretChange={setCuratedOAuthClientSecret}
      required={false}
    />
  ) : null;
  const connectionDefaults = renderConnectionDefaults?.() ?? null;
  const curatedOAuthDefaults = automaticCustomerClientFields
    ? renderConnectionDefaults?.(
        automaticCustomerClientFields,
        oauthPhase === "error" || curatedOAuthClientId.trim().length > 0,
      ) ?? null
    : connectionDefaults;

  const showCuratedOAuthState = Boolean(
    automaticOAuthEntry
    && step === "key"
    && (directOAuthEntry || oauthPhase !== "entry"),
  );

  // "unreachable" means Cloud did not answer the check, not that this instance
  // is unenrolled. Offering enrollment there sends a Cloud workspace (or an
  // already-enrolled instance) into a flow that cannot succeed; a retry can.
  const cloudConnectorUnreachable = connectorEnrollmentQuery.data?.status === "unreachable";
  // Incomplete managed identity settings: registration cannot run here, and
  // only an administrator can finish the settings.
  const cloudConnectorMisconfigured = connectorEnrollmentQuery.data?.status === "misconfigured";
  const managedConnectorUnavailable = Boolean(
    step === "key"
    && entry
    && requestedDefinitionUsesManagedConnector
    && !entryAdvertisesManagedConnector
    && (connectorEnrollmentQuery.data?.configured === true || cloudConnectorUnreachable || cloudConnectorMisconfigured)
  );

  const showConnectorEnrollmentStep = Boolean(
    step === "key"
    && entry
    && requestedDefinitionUsesManagedConnector
    && !entryAdvertisesManagedConnector
    && !cloudConnectorUnreachable
    && !cloudConnectorMisconfigured
    && (
      connectorEnrollmentQuery.isLoading
      || connectorEnrollmentView.kind === "error"
      || connectorEnrollmentQuery.data?.configured !== true
    )
  );

  if (workspaceConsent) return <GoogleWorkspaceServicesDialog
    connection={workspaceConnection}
    initial={workspaceDraft}
    onCancel={selection => { if (selection) setWorkspaceDraft(selection); setWorkspaceConsent(null); setOAuthPhase("entry"); onPhaseChange?.("requested"); }}
    onContinue={selection => {
      workspaceSelectionRef.current = selection;
      setWorkspaceDraft(selection);
      const proceed = workspaceConsent;
      setWorkspaceConsent(null);
      proceed();
    }}
  />;

  const beginDirectOAuth = async () => {
    if (!automaticOAuthEntry) return;
    if (pendingOAuthLookupRef.current) return;
    directOAuthAccessConfirmedRef.current = true;
    setOAuthError(null);
    setOAuthPhase("starting");
    const connection = connectResult?.connection ?? resumableOAuthConnection;
    if (connection && automaticCustomerClientFields && curatedOAuthClientId.trim()) {
      // The draft exists but its client must change: resume it through
      // connect so the operator's client replaces the refused registration.
      customerClientResumeRef.current = connection.id;
      connectApp(automaticOAuthEntry);
      return;
    }
    if (connection) {
      startOAuth(connection);
      return;
    }
    // Cached empty lists cannot authorize creation. A fresh lookup also
    // recovers an earlier create whose response never reached this tab.
    // Reserve the dialog window while this click still has user activation.
    if (!isGoogleWorkspaceUnifiedSlug(automaticOAuthEntry?.slug) || workspaceSelectionRef.current) reserveOAuthPopup();
    const lookup = { scope: oauthLookupScope, account: bindAccount(queryClient) };
    pendingOAuthLookupRef.current = lookup;
    const isCurrentLookup = () => pendingOAuthLookupRef.current === lookup && oauthLookupScopeRef.current === lookup.scope && lookup.account.isCurrentScope();
    directOAuthRetryingRef.current = true;
    try {
      const [applications, connections] = await Promise.all([
        toolsApi.listApplications(selectedCompanyId!, { cache: "no-store", fresh: true }),
        toolsApi.listConnections(selectedCompanyId!, { cache: "no-store", fresh: true }),
      ]);
      if (!isCurrentLookup()) return;
      queryClient.setQueryData(queryKeys.tools.applications(selectedCompanyId!), applications);
      queryClient.setQueryData(queryKeys.tools.connections(selectedCompanyId!), connections);
      const refreshedResumeConnection = resumeConnectionId
        ? (connections.connections ?? []).find(
            (candidate) =>
              candidate.id === resumeConnectionId
              && candidate.authKind === "oauth"
              && (!entry || (selectedSetupMethod !== null && oauthConnectionMatchesMethod(candidate, selectedSetupMethod))),
          ) ?? null
        : null;
      const refreshedConnection = refreshedResumeConnection ?? reusableOAuthConnection(
        directOAuthSource,
        applications.applications ?? [],
        connections.connections ?? [],
        {
          ...(createNewConnection ? { applicationId: prefill.applicationId, draftOnly: true } : {}),
          method: selectedSetupMethod,
        },
      );
      if (refreshedConnection && !resumeConnectionId) {
        // Adopt the durable draft's identity before resuming it, so the
        // stated default on screen matches what is about to be authorized.
        setGrantKind(
          refreshedConnection.credentialPolicy === "per_user"
            ? "user"
            : refreshedConnection.credentialPolicy === "per_agent"
              ? "agent"
              : "organization",
        );
      }
      if (refreshedConnection) {
        startOAuth(refreshedConnection);
      } else {
        connectApp(automaticOAuthEntry);
      }
    } catch {
      if (!isCurrentLookup()) return;
      oauthPopupRef.current?.close();
      oauthPopupRef.current = null;
      setOAuthPhase("error");
      setOAuthError("Paperclip couldn’t check for an existing connection. Try again.");
    } finally {
      if (pendingOAuthLookupRef.current === lookup) {
        if (!isCurrentLookup()) {
          cancelOAuthLookup();
          setOAuthPhase("entry");
          setOAuthError(null);
        } else {
          pendingOAuthLookupRef.current = null;
          directOAuthRetryingRef.current = false;
        }
      }
    }
  };
  if (entry && !directOAuthLookupPending) {
    oneClickRef.current = {
      eligible: Boolean(
        showCuratedOAuthState
        && automaticOAuthEntry
        && directOAuthEntry
        && oauthPhase === "entry"
        && !resumeConnectionId
        && !SIGN_IN_GUIDANCE_SLUGS.has(entry.slug)
        && !isGoogleWorkspaceUnifiedSlug(entry.slug)
        && additionalSettingsValid,
      ),
      begin: () => void beginDirectOAuth(),
    };
  }

  if (showCuratedOAuthState && automaticOAuthEntry) {
    return (
      <OAuthConnectStateScreen
        entry={automaticOAuthEntry}
        resuming={Boolean(resumeConnectionId)}
        phase={oauthPhase}
        error={oauthError}
        recoveryActions={oauthCallbackCode === "github_installation_required" ? {
          installationUrl: githubInstallationUrl,
          managementUrl: githubManagementUrl,
        } : intentGitHubRecovery ?? undefined}
        authorizationHost={authorizationHost}
        authorizationUrl={authorizationFallbackUrl}
        manualCodeCompletion={manualCodeCompletionProp}
        guidance={entry && SIGN_IN_GUIDANCE_SLUGS.has(entry.slug) && accessStepMethod ? (
          <div className="space-y-3 text-sm text-muted-foreground">
            <p>{accessStepMethod.guidanceMd}</p>
            <ul className="list-disc space-y-2 pl-5">
              {accessStepMethod.warnings?.map((warning) => <li key={warning}>{warning}</li>)}
            </ul>
          </div>
        ) : null}
        defaults={curatedOAuthDefaults}
        settingsValid={additionalSettingsValid}
        onOpenAuthorization={openAuthorizationTab}
        cancelling={cancellingSignIn}
        onRetry={beginDirectOAuth}
        onBack={() => {
          oauthHandoffAbortRef.current?.abort();
          clearManualOAuthContext();
          setOAuthPhase("entry");
          setOAuthError(null);
          backToGallery();
        }}
        onCancel={async () => {
          if (cancellingSignIn) return;
          cancelOAuthLookup();
          oauthHandoffAbortRef.current?.abort();
          clearManualOAuthContext();
          if (!await cancelFirstSignInDraft()) return;
          (onCancel ?? (() => navigate("/apps")))();
        }}
      />
    );
  }

  // A pasted endpoint that needs browser sign-in gets the same waiting/retry
  // screen a curated OAuth app does, minus the branding it doesn't have.
  if (genericOAuthPending && !entry && linkUrl && step === "key") {
    return (
      <OAuthConnectStateScreen
        identity={{
          name: linkName.trim() || endpointHost(linkUrl) || "this server",
          unverifiedHost: endpointHost(linkUrl),
        }}
        // A pasted endpoint walks the generic wizard, so keep that model rather
        // than dropping to the curated one.
        steps={{ labels: byo ? BYO_STEP_LABELS : STEP_LABELS, activeIndex: STEP_INDEX.key }}
        phase={oauthPhase}
        error={oauthError}
        authorizationHost={authorizationHost}
        authorizationUrl={authorizationFallbackUrl}
        manualCodeCompletion={manualCodeCompletionProp}
        defaults={connectionDefaults}
        onOpenAuthorization={openAuthorizationTab}
        cancelling={cancellingSignIn}
        onRetry={() => {
          setOAuthError(null);
          clearManualOAuthContext();
          const connection = connectResult?.connection;
          if (connection) {
            setOAuthPhase("starting");
            startOAuth(connection);
            return;
          }
          // No draft to resume, so fall back to the setup screen rather than
          // creating a second connection for the same endpoint.
          setGenericOAuthPending(false);
          setOAuthPhase("entry");
        }}
        onBack={() => {
          oauthHandoffAbortRef.current?.abort();
          clearManualOAuthContext();
          setGenericOAuthPending(false);
          setOAuthPhase("entry");
          setOAuthError(null);
        }}
        onCancel={async () => {
          if (cancellingSignIn) return;
          cancelOAuthLookup();
          oauthHandoffAbortRef.current?.abort();
          clearManualOAuthContext();
          if (!await cancelFirstSignInDraft()) return;
          (onCancel ?? (() => navigate("/apps")))();
        }}
      />
    );
  }

  const appName =
    connectResult?.application.name ??
    entry?.name ??
    (linkName.trim() || defaultGenericMcpName(linkUrl) || "this app");
  const credentialSourceApps = vercelConnectMode
    ? visibleGalleryApps.filter(
        (app) => connectionMethodsForCredentialSource(app, credentialSource).length > 0,
      )
    : visibleGalleryApps;
  const zapierEntry = zapierSource
    ? galleryQuery.data?.apps.find((app) => app.slug === "zapier") ?? null
    : null;
  const reconnectAiMethod = reconnectConnection?.connectionPurpose === "ai"
    ? aiConnectionMetadataSchema.safeParse(reconnectConnection.config?.ai).data
    : undefined;
  const aiMethod = reconnectAiMethod ?? entry?.methods.find(method => method.key === connectionMethodKey)?.ai
    ?? (!connectionMethodKey && entry?.methods.every(method => method.ai) ? entry.methods[0]?.ai : undefined);
  const awsRoleStep = awsRoleSetup.renderStep({
    testing: connectMutation.isPending, connect: connectApp,
    selectMethod: (key) => {
      const nextMethod = credentialSourceMethods.find((candidate) => candidate.key === key);
      if (nextMethod) changeConnectionMethod(nextMethod);
    },
    accessLevel: configValues.accessLevel === "full" || configValues.accessLevel === "read_only" ? configValues.accessLevel : undefined,
  });
  const githubAppStep =
    step === "key" &&
    entry?.slug === "github" &&
    activeMethod?.key === "github-app" &&
    !managedConnectorUnavailable &&
    !showConnectorEnrollmentStep ? (
      <GitHubAppAgentSetup
        companyId={selectedCompanyId}
        appId={typeof configValues.appId === "string" ? configValues.appId : ""}
        installationId={typeof configValues.installationId === "string" ? configValues.installationId : ""}
        privateKey={credentials["credentials.privateKey"] ?? ""}
        onAppIdChange={(value) => setConfigValues((prev) => ({ ...prev, appId: value }))}
        onInstallationIdChange={(value) => setConfigValues((prev) => ({ ...prev, installationId: value }))}
        onPrivateKeyChange={(value) => setCredentials((prev) => ({ ...prev, "credentials.privateKey": value }))}
        error={connectMutation.error ? describeError(connectMutation.error).body : oauthError}
        submitting={connectMutation.isPending}
        canSubmit={
          /^[1-9][0-9]{0,19}$/.test(typeof configValues.appId === "string" ? configValues.appId.trim() : "") &&
          (!configValues.installationId ||
            (typeof configValues.installationId === "string" &&
              (configValues.installationId.trim() === "" || /^[1-9][0-9]{0,19}$/.test(configValues.installationId.trim())))) &&
          Boolean((credentials["credentials.privateKey"] ?? "").trim()) &&
          !dedicatedAgentMissing
        }
        defaults={connectionDefaults}
        onBack={() => {
          const defaultMethod = entry.methods.find((candidate) => candidate.oauthStrategy === "paperclip_cloud_connector");
          if (defaultMethod) {
            changeConnectionMethod(defaultMethod);
          } else {
            backToGallery();
          }
        }}
        onSubmit={() => connectApp()}
      />
    ) : undefined;
  const customCredentialStep = awsRoleStep ?? githubAppStep ?? (entry ? renderCredentialStep?.({ app: entry, name: galleryName || entry.name, grantKind: effectiveGrantKind, agentIds: [...installAgentIds], allAgents: installChoice === "all", onBack: () => backToGallery() }) : undefined);
  const openAiPageIntro = host === "page" && step === "key" && aiMethod?.provider === "openai"
    && Boolean(selectedCompanyId) && customCredentialStep == null
    && !managedConnectorUnavailable && !showConnectorEnrollmentStep;
  const cancelSetup = onCancel ?? (() => navigate("/apps"));
  const credentialStep = customCredentialStep ?? (entry && aiMethod && selectedCompanyId ? <AiConnectionCredentialStep
    connectPage
    renderPageIntro={openAiPageIntro ? (showCancel) => <>{renderHeader(showCancel)}{settingsStep}</> : undefined}
    defaults={reconnectConnection ? undefined : connectionDefaults}
    companyId={selectedCompanyId} provider={aiMethod.provider} fixedMethod={Boolean(aiConnection && aiConnection.mode !== "responsible_user")} initialMethod={reconnectConnection?.connectionPurpose === "ai" ? (reconnectConnection.config?.ai as { method: "subscription" | "api_key" }).method : aiMethod.method}
    connectionId={reconnectConnection?.connectionPurpose === "ai" ? reconnectConnection.id : undefined}
    name={reconnectConnection?.connectionPurpose === "ai" ? reconnectConnection.name : galleryName || `My ${entry.name} ${aiMethod.method === "subscription" ? "subscription" : "API"}`}
    ownership={(reconnectConnection?.connectionPurpose === "ai" ? reconnectConnection.credentialPolicy === "shared" : effectiveGrantKind === "organization") ? "shared" : "personal"}
    agentIds={[...installAgentIds]} allAgents={installChoice === "all"}
    onCancel={cancelSetup}
    onComplete={result => { onComplete?.({ connectionId: result.connectionId }); if (!onComplete) navigate(`/apps/${result.connectionId}/permissions`); }}
  /> : undefined);
  // One screen per connector (PAP-659): a selected app has a single step, so
  // its stepper collapses to nothing rather than showing one lonely dot.
  const stepLabels = reconnectConnection?.connectionPurpose === "ai" ? ["Reconnect account"] : credentialStep !== undefined
    ? ["Connect account"]
    : zapierSource
    ? ZAPIER_STEP_LABELS
    : entry && setupCredentialSourceMethods.length > 1
      ? ["Choose connection"]
    : entry && setupCredentialSourceMethods[0]?.auth === "oauth"
      ? ["Sign in"]
    : isGoogleSheetsRobotMethod(entry, connectionMethodKey)
      ? ["Share sheet"]
      : entry
        ? ["Add your key"]
      : byo
        ? BYO_STEP_LABELS
      : STEP_LABELS;
  const stepIndex = reconnectConnection?.connectionPurpose === "ai" ? 0 : (zapierSource || entry) && step !== "gallery" && step !== "success"
    ? SELECTED_APP_STEP_INDEX[step]
    : step === "success"
      ? stepLabels.length
      : STEP_INDEX[step];

  function renderHeader(showCancel: boolean) {
    if (step === "success" || (byoOnly && step === "gallery")) return null;
    return <StepHeader
      subtitle={
        step === "gallery"
          ? vercelConnectMode
            ? "Choose a reviewed app to connect through Vercel."
            : "Pick the app you want your agents to use."
          : stepLabels.length <= 1
            ? undefined
            : `Step ${stepIndex + 1} of ${stepLabels.length}`
      }
      step={step}
      activeIndex={stepIndex}
      labels={stepLabels}
      appIdentity={
        zapierSource
          ? { name: "Zapier", logoUrl: zapierEntry?.branding.logoUrl ?? null, darkLogoUrl: zapierEntry?.branding.darkLogoUrl ?? null }
          : entry && step !== "gallery"
            ? { name: aiMethod?.provider === "github" ? "GitHub Copilot" : entry.name, logoUrl: entry.branding.logoUrl, darkLogoUrl: entry.branding.darkLogoUrl ?? null }
          : undefined
      }
      unverifiedHost={!entry && !zapierSource && step !== "gallery" ? endpointHost(linkUrl) : null}
      onCancel={showCancel ? cancelSetup : undefined}
    />;
  }

  const settingsStep = step === "key" && connectionSettings && <div className="mx-auto mb-6 max-w-xl">{connectionSettings}</div>;

  return (
    <div className="max-w-5xl">
      {!openAiPageIntro && <>{renderHeader(true)}{settingsStep}</>}

      {step === "gallery" && (
        <GalleryStep
          loading={galleryQuery.isLoading || galleryView.kind === "reconnecting"}
          initialLink={linkUrl}
          apps={credentialSourceApps}
          vercelConnect={vercelConnectMode}
          vercelConnectAvailability={galleryQuery.data?.credentialSources?.vercelConnect ?? null}
          byo={byo}
          byoOnly={byoOnly}
          source={searchParams.get("source")}
          onPick={useMatchedGalleryEntry}
          onUseLink={(url) => {
            const matchedEntry = getAppDefinitionForUrl(url, visibleGalleryApps);
            setEntry(null);
            setGalleryName("");
            setLinkUrl(url);
            linkNameEditedRef.current = Boolean(matchedEntry?.name);
            linkAuthManuallyChangedRef.current = false;
            setLinkProbeResult(null);
            setLinkName(matchedEntry?.name ?? defaultGenericMcpName(url) ?? "");
            setLinkNeedsKey(false);
            setLinkKey("");
            setCredentials({});
            setGoogleSheetsLinks("");
            setGoogleSheetsError(null);
            setInstallAgentIds(new Set(requestedAgentId ? [requestedAgentId] : []));
            setInstallChoice(requestedAgentId ? "specific" : "all");
            setGrantKind(reconnectGrantKind ?? (requestedAgentId ? "user" : "organization"));
            setStep("key");
          }}
        />
      )}

      {managedConnectorUnavailable && entry ? (
        <div className="mx-auto max-w-xl rounded-xl border border-border bg-card p-6">
          <h2 className="text-lg font-semibold text-foreground">{entry.name} sign-in is unavailable</h2>
          <p className="mt-2 text-sm text-muted-foreground">
            {cloudConnectorUnreachable
              ? `Paperclip couldn’t reach Paperclip Cloud to start ${entry.name} sign-in. Try again in a moment.`
              : cloudConnectorMisconfigured
              ? `${entry.name} sign-in through Paperclip Cloud isn’t set up on this instance. Ask your instance administrator to finish the Paperclip Cloud settings.`
              : `This instance is connected to Paperclip, but ${entry.name} sign-in is not currently available. Try again shortly or contact your instance administrator.`}
          </p>
          <FallbackConnectionMethods
            appName={entry.name}
            methods={fallbackNonManagedMethods}
            open={connectorEnrollmentAdvancedOpen}
            onOpenChange={setConnectorEnrollmentAdvancedOpen}
            onSelectMethod={changeConnectionMethod}
          />
          <div className="mt-6 flex items-center justify-between gap-3">
            <Button type="button" variant="ghost" onClick={backToGallery}>Back</Button>
            <Button
              type="button"
              disabled={galleryQuery.isFetching || connectorEnrollmentQuery.isFetching}
              onClick={() => {
                void galleryQuery.refetch();
                void connectorEnrollmentQuery.refetch();
              }}
            >
              {galleryQuery.isFetching || connectorEnrollmentQuery.isFetching ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Try again
            </Button>
          </div>
        </div>
      ) : step === "key" && entry && showConnectorEnrollmentStep ? (
        <div className="mx-auto max-w-xl">
          <div className="rounded-xl border border-border bg-card p-6">
            <div className="flex items-start gap-3">
              <div className="rounded-lg bg-muted p-2 text-muted-foreground">
                <Cloud className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <h2 className="text-lg font-semibold text-foreground">
                  Connect with Paperclip
                </h2>
                <p className="mt-2 text-sm text-muted-foreground">
                  You must connect this instance to Paperclip to connect to {entry.name} (you only need to do this once).
                </p>
              </div>
            </div>

            <FallbackConnectionMethods
              appName={entry.name}
              methods={fallbackNonManagedMethods}
              open={connectorEnrollmentAdvancedOpen}
              onOpenChange={setConnectorEnrollmentAdvancedOpen}
              onSelectMethod={changeConnectionMethod}
            />

            {connectorEnrollmentView.kind === "error" || connectorEnrollmentError ? (
              <InlineBanner tone="danger" className="mt-4">
                {connectorEnrollmentError ?? "Paperclip couldn’t check Cloud registration. Try again."}
              </InlineBanner>
            ) : null}

            {enrollmentAuthorizationUrl ? (
              <p className="mt-4 text-sm text-muted-foreground">
                Finish authorization in the opened window.{' '}
                <a className="underline" href={enrollmentAuthorizationUrl} target="_blank" rel="noopener noreferrer">
                  Open authorization in a new tab
                </a>
              </p>
            ) : null}
            {connectionDefaults}
            <div className="mt-6 flex items-center justify-between gap-3">
              <Button type="button" variant="ghost" onClick={backToGallery}>
                Back
              </Button>
              <Button
                type="button"
                disabled={connectorEnrollmentQuery.isLoading || startConnectorEnrollment.isPending}
                onClick={() => {
                  setConnectorEnrollmentError(null);
                  reserveOAuthPopup();
                  preserveEnrollmentAccess();
                  // Let the server reuse a live enrollment or replace an expired
                  // one. A cached verification URL may expire while this page is open.
                  startConnectorEnrollment.mutate();
                }}
              >
                {startConnectorEnrollment.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                {connectorEnrollmentQuery.data?.status === "pending"
                  ? "Continue"
                  : "Connect with Paperclip"}
              </Button>
            </div>
          </div>
        </div>
      ) : step === "key" && entry && credentialStep !== undefined ? credentialStep : step === "key" && entry ? (
        <KeyStep
          companyId={selectedCompanyId}
          settingsValid={additionalSettingsValid && !dedicatedAgentMissing}
          entry={entry}
          selfHostedGoogleApp={!cloudInstance && Boolean(getConnectableAppDefinition(entry.slug)?.methods.some(isCloudOnlyConnectionMethod))}
          error={connectMutation.error ? describeError(connectMutation.error).body : oauthError}
          authorizationUrl={oauthPhase === "error" ? authorizationFallbackUrl : null}
          onOpenAuthorization={openAuthorizationTab}
          values={credentials}
          onChange={setCredentials}
          oauthClientId={curatedOAuthClientId}
          onOAuthClientIdChange={setCuratedOAuthClientId}
          oauthClientSecret={curatedOAuthClientSecret}
          oauthCallbackUrl={callbackUrlForSetup}
          canReuseOAuthClientSecret={Boolean(
            identityConnection?.config?.oauth
            && (identityConnection.config.oauth as Record<string, unknown>).clientId === curatedOAuthClientId.trim()
            && identityConnection.hasSavedOAuthClientSecret
          )}
          onOAuthClientSecretChange={setCuratedOAuthClientSecret}
          credentialSource={credentialSource}
          vercelConnector={vercelConnector}
          onVercelConnectorChange={setVercelConnector}
          vercelConnectAvailability={galleryQuery.data?.credentialSources?.vercelConnect ?? null}
          methodKey={connectionMethodKey}
          onMethodChange={changeConnectionMethod}
          configValues={configValues}
          onConfigChange={setConfigValues}
          pluginSettings={pluginSettings}
          onPluginSettingsChange={setPluginSettings}
          googleSheetsLinks={googleSheetsLinks}
          googleSheetsError={googleSheetsError}
          onGoogleSheetsLinksChange={(next) => {
            setGoogleSheetsLinks(next);
            setGoogleSheetsError(null);
          }}
          workspaceServices={isGoogleWorkspaceUnifiedSlug(entry.slug) && !identityConnection ? (workspaceDraft ?? GOOGLE_WORKSPACE_DEFAULT_SELECTION) : undefined}
          onWorkspaceServicesChange={isGoogleWorkspaceUnifiedSlug(entry.slug) && !identityConnection ? (next) => {
            setWorkspaceDraft(next);
            workspaceSelectionRef.current = next;
          } : undefined}
          submitting={connectMutation.isPending}
          renderDefaults={renderConnectionDefaults ?? undefined}
          // Back returns to the connector gallery for new, resumed, and
          // reconnected accounts. Cancel is the separate exit to the app list.
          onBack={backToGallery}
          onConnect={() => {
            if (isGoogleWorkspaceUnifiedSlug(entry.slug) && !identityConnection && !workspaceSelectionRef.current) {
              const selected = workspaceDraft ?? GOOGLE_WORKSPACE_DEFAULT_SELECTION;
              workspaceSelectionRef.current = selected;
            }
            if (isGoogleSheetsRobotMethod(entry, connectionMethodKey)) {
              const parsed = parseGoogleSheetIds(googleSheetsLinks);
              if (parsed.invalidCount > 0) {
                setGoogleSheetsError("That doesn't look like a Google Sheets link.");
                return;
              }
              if (parsed.ids.length === 0) {
                setGoogleSheetsError("Paste at least one Google Sheets link.");
                return;
              }
            }
            const selectedMethod = availableToolConnectionMethod(
              entry,
              connectionMethodKey || null,
            );
            const selectedMethodHasProviderFields = Boolean(
              selectedMethod?.credentialFields?.length
              || selectedMethod?.tenantFields?.some((field) => !field.hidden)
              || selectedMethod?.extensionFields?.some((field) => !field.hidden),
            );
            if (
              selectedMethod
              && connectionMethodSupportsAutomaticOAuth(selectedMethod)
              && resumableOAuthConnection
              && !selectedMethodHasProviderFields
              && !curatedOAuthClientId.trim()
            ) {
              directOAuthAccessConfirmedRef.current = true;
              setOAuthError(null);
              setOAuthPhase("starting");
              startOAuth(resumableOAuthConnection);
              return;
            }
            setOAuthError(null);
            setAuthorizationFallbackUrl(null);
            if (selectedMethod && connectionMethodSupportsAutomaticOAuth(selectedMethod)) {
              directOAuthAccessConfirmedRef.current = true;
              setOAuthPhase("starting");
            }
            connectApp();
          }}
        />
      ) : null}

      {/* A deep link can arrive before the gallery resolves its definition.
          The Access step used to carry that wait; without it the connect screen
          has to show the wait itself rather than render nothing. */}
      {step === "key" && !entry && !linkUrl && !zapierSource && requestedAppKey && (
        <div className="mx-auto max-w-xl" aria-busy="true" aria-label={`Loading ${requestedAppKey} setup`}>
          <Skeleton className="h-6 w-2/3 rounded-md" />
          <Skeleton className="mt-3 h-4 w-full rounded-md" />
          <Skeleton className="mt-8 h-11 w-40 rounded-md" />
        </div>
      )}

      {step === "key" && !entry && linkUrl && !zapierSource && (
        <GenericMcpConnectStep
          link={linkUrl}
          name={linkName}
          onNameChange={(next) => {
            linkNameEditedRef.current = true;
            setLinkName(next);
          }}
          needsKey={linkNeedsKey}
          keyValue={linkKey}
          onKeyChange={setLinkKey}
          authMode={linkAuthMode}
          onAuthModeChange={(next) => {
            linkAuthManuallyChangedRef.current = next !== "auto";
            setLinkAuthMode(next);
            setLinkGuidance(null);
            // Leaving the simple path means the explicit choice governs; drop the
            // "does it need a key?" answer so the two can't disagree.
            if (next !== "auto") setLinkNeedsKey(false);
            if (next !== "bearer" && next !== "auto") setLinkKey("");
          }}
          headers={linkHeaders}
          onHeadersChange={(next) => {
            setLinkHeaders(next);
            setLinkGuidance(null);
          }}
          oauthClientId={linkOAuthClientId}
          onOAuthClientIdChange={setLinkOAuthClientId}
          oauthClientSecret={linkOAuthClientSecret}
          onOAuthClientSecretChange={setLinkOAuthClientSecret}
          callbackUrl={genericMcpCallbackUrl}
          advancedOpen={linkAdvancedOpen}
          onAdvancedOpenChange={setLinkAdvancedOpen}
          guidance={linkGuidance}
          probing={linkProbing}
          probeResult={linkProbeResult}
          matchedEntry={linkMatchedEntry}
          onUseMatchedEntry={linkMatchedEntry ? () => useMatchedGalleryEntry(linkMatchedEntry) : undefined}
          submitting={connectMutation.isPending || genericOAuthPending}
          defaults={
            editAuthRequested
            && reconnectConnection
            && reconnectConnection.status !== "archived"
            && reconnectConnection.firstSignInPending !== true
              ? <p className="text-sm text-muted-foreground">
                  Your existing agent access and action permissions will stay unchanged.
                </p>
              : connectionDefaults
          }
          onBack={backToGallery}
          onConnect={() => {
            setLinkGuidance(null);
            connectApp();
          }}
          machineSignIn={effectiveGrantKind === "organization" && selectedCompanyId && !reconnectConnectionId
            ? { companyId: selectedCompanyId, applicationId: prefill.applicationId, onConnected: acceptMachineSignInResult }
            : null}
        />
      )}

      {step === "key" && !entry && zapierSource && (
        <ZapierConnectStep
          link={linkUrl}
          onLinkChange={setLinkUrl}
          submitting={connectMutation.isPending}
          defaults={connectionDefaults}
          onBack={backToGallery}
          onConnect={() => connectApp()}
        />
      )}

      {step === "success" && (
        <ConnectionSetupCompletionScreen
          appName={appName}
          logoUrl={entry?.branding.logoUrl}
          darkLogoUrl={entry?.branding.darkLogoUrl}
          summary={accessSummaryLines({
            grantKind: effectiveGrantKind,
            authKind: accessStepAuthKind,
            installChoice,
            installCount: installAgentIds.size,
            enabledCount: Object.values(enabled).filter(Boolean).length,
          })}
          statedDefault={connectionDefaultSummarySentence({
            grantKind: effectiveGrantKind,
            authKind: accessStepAuthKind,
            installChoice,
            installCount: installAgentIds.size,
            lockedAgentId: requestedAgentId ?? null,
          })}
          onChangeDefault={host === "page" && connectResult?.connectionId
            ? () => navigate(`/apps/${connectResult.connectionId}/permissions`)
            : undefined}
          onDone={onCancel ?? (() => navigate(
            host === "page" && connectResult?.connectionId
              ? `/apps/${connectResult.connectionId}/permissions`
              : "/apps",
          ))}
        />
      )}
    </div>
  );
}

export function OAuthConnectStateScreen({
  entry,
  identity,
  resuming = false,
  phase,
  error,
  recoveryActions,
  authorizationHost,
  authorizationUrl,
  manualCodeCompletion,
  steps = { labels: OAUTH_SIGN_IN_STEP_LABELS, activeIndex: 0 },
  guidance,
  defaults,
  onRetry,
  settingsValid = true,
  cancelling = false,
  onOpenAuthorization,
  onBack,
  onCancel,
}: {
  /** A curated app. Omit for a generic endpoint and pass `identity` instead. */
  entry?: AppDefinition | null;
  /** Identity for an unknown remote MCP server: its own name plus its host. */
  identity?: { name: string; unverifiedHost: string | null };
  /** This screen is continuing a durable draft rather than creating a new one. */
  resuming?: boolean;
  phase: OAuthConnectPhase;
  error?: string | null;
  recoveryActions?: { installationUrl: string | null; managementUrl: string | null };
  /**
   * Host of the authorization page being opened. A valid HTTPS authorization
   * page can still be a phishing page, so the operator sees exactly which host
   * they are being handed to (PAP-17099).
   */
  authorizationHost?: string | null;
  /** Already validated by prepareOAuthNavigation; used for a native browser link. */
  authorizationUrl?: string | null;
  /** Optional fallback for completing direct OAuth by pasting a code or callback URL. */
  manualCodeCompletion?: ManualOAuthCodeCompletionProps;
  /**
   * Step model of the flow that opened this screen, so the stepper keeps the
   * shape it had on the previous screen. Defaults to the two-step curated
   * sign-in model for hosts that have no wizard of their own.
   */
  steps?: { labels: string[]; activeIndex: number };
  /** Provider-specific warnings that must be read before authorizing. */
  guidance?: ReactNode;
  /** The stated default and its Advanced disclosure (PAP-659 C0). */
  defaults?: ReactNode;
  settingsValid?: boolean;
  cancelling?: boolean;
  onOpenAuthorization?: () => void;
  onRetry: () => void;
  onBack: () => void;
  onCancel: () => void;
}) {
  const serverName = entry?.name ?? identity?.name ?? "this server";
  const unverifiedHost = entry ? null : identity?.unverifiedHost ?? null;
  const approvalAction = entry ? "choose a workspace and approve access" : "sign in and approve access";
  const status = phase === "entry"
    ? {
        title: resuming
          ? `Finish connecting ${serverName}`
          : `Connect ${serverName} to Paperclip`,
        body: resuming
          ? `Your connection is saved. Continue in ${serverName} to approve access; its identity and agent access will stay the same.`
          : `Paperclip will open ${serverName} so you can ${approvalAction}.`,
      }
    : phase === "starting"
      ? {
          title: "Preparing secure sign-in",
          body: `Paperclip is creating a secure ${serverName} connection.`,
        }
      : phase === "redirecting"
        ? {
            title: `Waiting for ${serverName}`,
            body: authorizationHost
              ? `Continue at ${authorizationHost} to ${approvalAction}. Only approve access if you recognize that address.`
              : `Continue in ${serverName} to ${approvalAction}.`,
          }
        : {
            title: `${serverName} couldn’t connect`,
            body: error ?? "Paperclip couldn’t start secure sign-in. Try again.",
          };

  return (
    <div className="max-w-5xl">
      <StepHeader
        subtitle={entry ? "Secure sign-in" : "Secure MCP sign-in"}
        step="key"
        activeIndex={steps.activeIndex}
        labels={steps.labels}
        appIdentity={entry ? { name: entry.name, logoUrl: entry.branding.logoUrl, darkLogoUrl: entry.branding.darkLogoUrl } : undefined}
        unverifiedHost={unverifiedHost}
        onCancel={onCancel}
      />
      <div className="mx-auto max-w-xl">
        <div className="flex items-start gap-3">
          <span className="mt-1 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-border bg-background">
            {phase === "error" ? (
              <Link2 className="h-5 w-5 text-destructive" />
            ) : phase === "entry" ? (
              <Lock className="h-5 w-5 text-muted-foreground" />
            ) : (
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            )}
          </span>
          <div className="min-w-0">
            <h2 className="text-xl font-bold tracking-tight">{status.title}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{status.body}</p>
          </div>
        </div>

        {phase === "entry" && guidance ? <div className="mt-4">{guidance}</div> : null}
        {phase === "entry" || phase === "error" ? defaults : null}

        {phase === "error" && recoveryActions && (recoveryActions.installationUrl || recoveryActions.managementUrl) ? (
          <div className="mt-4 flex flex-wrap gap-2">
            {recoveryActions.installationUrl ? (
              <Button type="button" variant="outline" asChild>
                <a href={recoveryActions.installationUrl} target="_blank" rel="noreferrer">
                  Install Paperclip on GitHub
                  <ArrowUpRight className="ml-1.5 h-3.5 w-3.5" />
                </a>
              </Button>
            ) : null}
            {recoveryActions.managementUrl ? (
              <Button type="button" variant="ghost" asChild>
                <a href={recoveryActions.managementUrl} target="_blank" rel="noreferrer">
                  Manage repositories on GitHub
                </a>
              </Button>
            ) : null}
          </div>
        ) : null}

        <div className="mt-6 flex flex-wrap items-center gap-2">
          {phase === "error" || phase === "entry" ? (
            <Button type="button" onClick={onRetry} disabled={!settingsValid || cancelling}>
              {phase === "entry"
                ? resuming ? `Finish with ${serverName}` : `Continue to ${serverName}`
                : "Try again"}
              {phase === "entry" ? <ArrowUpRight className="h-4 w-4" aria-hidden="true" /> : null}
            </Button>
          ) : phase === "redirecting" && authorizationUrl ? (
            <Button asChild>
              <a href={authorizationUrl} target="_blank" rel="noopener noreferrer" onClick={onOpenAuthorization}>
                Open sign-in in a new tab
                <ArrowUpRight className="ml-1.5 h-4 w-4" aria-hidden="true" />
              </a>
            </Button>
          ) : (
            <Button type="button" disabled>
              Preparing…
            </Button>
          )}
          {authorizationUrl && (phase === "error" || phase === "entry") ? (
            <Button variant="outline" asChild>
              <a href={authorizationUrl} target="_blank" rel="noopener noreferrer" onClick={onOpenAuthorization}>
                Open sign-in in a new tab
              </a>
            </Button>
          ) : null}
          <Button type="button" variant="ghost" onClick={onBack} disabled={cancelling}>Back</Button>
        </div>
        {manualCodeCompletion && (phase === "redirecting" || (phase === "error" && Boolean(authorizationUrl))) ? (
          <ManualOAuthCodePanel {...manualCodeCompletion} />
        ) : null}
      </div>
    </div>
  );
}

function ZapierConnectStep({
  link,
  onLinkChange,
  submitting,
  defaults,
  onBack,
  onConnect,
}: {
  link: string;
  onLinkChange: (next: string) => void;
  submitting: boolean;
  /** The stated default and its Advanced disclosure (PAP-659 C0). */
  defaults?: ReactNode;
  onBack: () => void;
  onConnect: () => void;
}) {
  const normalizedLink = normalizeAppLink(link);
  const zapierHostname = normalizedLink ? new URL(normalizedLink).hostname : "";
  const isZapierLink = zapierHostname === "zapier.com" || zapierHostname.endsWith(".zapier.com");

  return (
    <div className="mx-auto max-w-xl">
      <div>
        <label className="text-sm font-medium text-foreground">Zapier MCP URL</label>
        <Input
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={link}
          onChange={(event) => onLinkChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && isZapierLink && !submitting) onConnect();
          }}
          placeholder="https://mcp.zapier.com/api/v1/connect?token=…"
          className="mt-2 h-11"
          autoFocus
        />
        {link.trim() && !isZapierLink && (
          <p className="mt-2 text-xs text-destructive">Paste a valid Zapier URL to continue.</p>
        )}
      </div>

      {defaults}

      <div className="mt-6 flex items-center justify-between">
        <Button variant="ghost" onClick={onBack} disabled={submitting}>
          Back
        </Button>
        <Button onClick={onConnect} disabled={submitting || !isZapierLink}>
          {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {submitting ? "Checking…" : "Check link"}
        </Button>
      </div>
    </div>
  );
}

function GalleryStep({
  loading,
  initialLink = "",
  apps,
  byo = false,
  byoOnly = false,
  vercelConnect = false,
  vercelConnectAvailability = null,
  source = null,
  onPick,
  onUseLink,
}: {
  loading: boolean;
  initialLink?: string;
  apps: AppDefinition[];
  /** Entered via the "Connect your own MCP server" card (PAP-12371, Finding C): focus the link path. */
  byo?: boolean;
  /** Canonical BYO page: keep the focused URL setup without the app gallery. */
  byoOnly?: boolean;
  /** Isolated Vercel catalog: no native-provider or bring-your-own setup paths. */
  vercelConnect?: boolean;
  vercelConnectAvailability?: {
    available: boolean;
    manageUrl: string;
    reason: string | null;
  } | null;
  source?: string | null;
  onPick: (entry: AppDefinition) => void;
  onUseLink: (link: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [linkInput, setLinkInput] = useState(initialLink);
  const linkInputEdited = useRef(false);
  useEffect(() => {
    if (!linkInputEdited.current) setLinkInput(initialLink);
  }, [initialLink]);
  const [linkError, setLinkError] = useState<string | null>(null);
  const linkSectionRef = useRef<HTMLDivElement>(null);
  const linkInputRef = useRef<HTMLInputElement>(null);
  const linkInputSelectedRef = useRef(false);

  // Arriving from the BYO card: scroll the URL section into view and select its
  // input so the operator can paste immediately.
  useEffect(() => {
    if (!byo || (loading && !byoOnly) || linkInputSelectedRef.current) return;
    if (!byoOnly) linkSectionRef.current?.scrollIntoView?.({ block: "center" });
    linkInputRef.current?.focus();
    linkInputRef.current?.select();
    linkInputSelectedRef.current = true;
  }, [byo, byoOnly, loading]);
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return apps.filter((app) => !q || app.name.toLowerCase().includes(q));
  }, [apps, search]);
  const normalizedLink = normalizeAppLink(linkInput);
  const matchedEntry = normalizedLink ? getAppDefinitionForUrl(normalizedLink, apps) : null;
  const zapierSource = source === "zapier";

  const continueWithLink = () => {
    const next = normalizeAppLink(linkInput);
    if (!next) {
      setLinkError("Paste a full http or https link.");
      return;
    }
    setLinkError(null);
    onUseLink(next);
  };

  if (loading && !byoOnly) {
    return (
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
        {Array.from({ length: 8 }).map((_, i) => (
          <Skeleton key={i} className="h-32 w-full rounded-xl" />
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {vercelConnect ? (
        <div className="rounded-xl border border-border bg-card p-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <h2 className="text-lg font-bold tracking-tight">Connect through Vercel</h2>
              <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
                Create and manage the provider connector in Vercel. Paperclip stores its reference and applies agent access, policy, approval, and audit controls here.
              </p>
            </div>
            {vercelConnectAvailability ? (
              <Button asChild variant="outline" size="sm" className="shrink-0">
                <a href={vercelConnectAvailability.manageUrl} target="_blank" rel="noreferrer">
                  Open Vercel Connect
                  <ArrowUpRight className="ml-2 h-3.5 w-3.5" />
                </a>
              </Button>
            ) : null}
          </div>
          {vercelConnectAvailability?.available === false ? (
            <InlineBanner tone="danger" compact className="mt-4">
              {vercelConnectAvailability.reason ?? "Vercel Connect is unavailable on this instance."}
            </InlineBanner>
          ) : null}
        </div>
      ) : null}

      {!byoOnly && (
        <>
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search apps…"
              className="h-11 pl-9"
            />
          </div>

          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
            {filtered.map((app) => {
              const copy = appCopyFor(app.slug, app.description);
              const methods = availableToolConnectionMethods(app);
              const oauthBlocked = methods.length === 0 || methods.every((candidate) =>
                candidate.auth === "oauth"
                && !connectionMethodSupportsAutomaticOAuth(candidate)
                && !connectionMethodAcceptsCustomerOAuthClient(candidate)
              );
              const unavailable = app.availability?.available === false
                || (vercelConnect && vercelConnectAvailability?.available !== true);
              return (
                <button
                  key={app.slug}
                  type="button"
                  disabled={oauthBlocked || unavailable}
                  title={
                    unavailable
                      ? app.availability?.reason ?? vercelConnectAvailability?.reason ?? undefined
                      : undefined
                  }
                  onClick={() => onPick(app)}
                  className={cn(
                    "flex flex-col rounded-xl border border-border bg-card p-4 text-left transition-colors",
                    oauthBlocked || unavailable ? "cursor-not-allowed opacity-60" : "hover:border-foreground/30 hover:bg-accent/40",
                  )}
                >
                  <AppLogo name={app.name} logoUrl={app.branding.logoUrl} darkLogoUrl={app.branding.darkLogoUrl} size={36} />
                  <div className="mt-3 text-sm font-bold text-foreground">{app.name}</div>
                  <div className="mt-1 line-clamp-2 text-xs text-muted-foreground">{copy.tagline}</div>
                  <div className="mt-3 text-xs font-semibold text-foreground">
                    {unavailable ? (
                      <span className="text-muted-foreground">
                        {app.availability?.reason ?? vercelConnectAvailability?.reason ?? "Unavailable on this instance."}
                      </span>
                    ) : oauthBlocked ? (
                      <span className="text-muted-foreground">Unavailable</span>
                    ) : (
                      <span>Connect →</span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          {filtered.length === 0 && (
            <div className="py-10 text-center text-sm text-muted-foreground">No apps match “{search}”.</div>
          )}
        </>
      )}

      {!vercelConnect ? <div
        ref={linkSectionRef}
        className={cn(
          "grid gap-4 border-t border-border pt-5 md:grid-cols-(--gtc-13)",
          byo && "-mx-3 rounded-xl border border-primary/40 bg-primary/[0.04] px-3 pb-4 md:mx-0",
        )}
      >
        <div>
          <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Link2 className="h-4 w-4 text-muted-foreground" />
            {zapierSource ? "Connect Zapier" : byo ? "Connect your own MCP server" : "Connect with a link"}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {zapierSource
              ? "Paste the complete MCP URL Zapier gives you, including its token."
              : byo
              ? "Paste your MCP server’s URL. Paperclip detects how it signs in and discovers its tools."
              : "Paste a setup link from an app that is not listed here."}
          </p>
          {!zapierSource && (
            <p className="mt-1 text-xs text-muted-foreground">
              Any remote tool URL works here — including a local MCP server like{" "}
              <code className="rounded bg-muted px-1 py-0.5 text-xs">http://127.0.0.1:8848/mcp</code>.
            </p>
          )}
          {matchedEntry && (
            <div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 px-3 py-2">
              <div className="flex min-w-0 items-center gap-2 text-sm">
                <AppLogo name={matchedEntry.name} logoUrl={matchedEntry.branding.logoUrl} darkLogoUrl={matchedEntry.branding.darkLogoUrl} size={24} />
                <span className="truncate">This looks like {matchedEntry.name}.</span>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={matchedEntry.availability?.available === false}
                onClick={() => {
                  setLinkError(null);
                  if (matchedEntry.slug === "zapier") {
                    continueWithLink();
                    return;
                  }
                  onPick(matchedEntry);
                }}
              >
                {matchedEntry.availability?.available === false
                  ? "Not available"
                  : matchedEntry.slug === "zapier"
                    ? "Continue"
                    : `Use ${matchedEntry.name}`}
              </Button>
            </div>
          )}
        </div>
        <div className="flex min-w-0 flex-col gap-2 sm:min-w-(--sz-360px)">
          <div className="flex gap-2">
            <Input
              ref={linkInputRef}
              type={zapierSource || matchedEntry?.slug === "zapier" ? "password" : "url"}
              autoComplete="off"
              spellCheck={false}
              aria-label="MCP server URL"
              value={linkInput}
              onChange={(e) => {
                linkInputEdited.current = true;
                setLinkInput(e.target.value);
                setLinkError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") continueWithLink();
              }}
              placeholder={zapierSource ? "https://mcp.zapier.com/api/v1/connect?token=…" : "https://example.com/actions"}
              className="h-10"
            />
            <Button type="button" variant="outline" onClick={continueWithLink}>
              Continue
            </Button>
          </div>
          {linkError && <div className="text-xs text-destructive">{linkError}</div>}
        </div>
      </div> : null}

    </div>
  );
}

function normalizeAppLink(value: string): string | null {
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function KeyStep({
  companyId,
  settingsValid = true,
  entry,
  selfHostedGoogleApp = false,
  error,
  authorizationUrl,
  onOpenAuthorization,
  values,
  onChange,
  oauthClientId,
  onOAuthClientIdChange,
  oauthClientSecret,
  oauthCallbackUrl: serverCallbackUrl,
  canReuseOAuthClientSecret,
  onOAuthClientSecretChange,
  credentialSource,
  vercelConnector,
  onVercelConnectorChange,
  vercelConnectAvailability,
  methodKey,
  onMethodChange,
  configValues,
  onConfigChange,
  pluginSettings = {},
  onPluginSettingsChange,
  googleSheetsLinks,
  googleSheetsError,
  onGoogleSheetsLinksChange,
  workspaceServices,
  onWorkspaceServicesChange,
  submitting,
  renderDefaults,
  onBack,
  onConnect,
}: {
  companyId?: string | null;
  settingsValid?: boolean;
  entry: AppDefinition;
  selfHostedGoogleApp?: boolean;
  error?: string | null;
  authorizationUrl?: string | null;
  onOpenAuthorization?: () => void;
  values: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
  oauthClientId: string;
  onOAuthClientIdChange: (next: string) => void;
  oauthClientSecret: string;
  oauthCallbackUrl: string;
  canReuseOAuthClientSecret: boolean;
  onOAuthClientSecretChange: (next: string) => void;
  credentialSource: ToolConnectionCredentialSource;
  vercelConnector: string;
  onVercelConnectorChange: (next: string) => void;
  vercelConnectAvailability: {
    available: boolean;
    manageUrl: string;
    reason: string | null;
  } | null;
  methodKey: string;
  onMethodChange: (method: ConnectionMethodDef | null) => void;
  configValues: Record<string, string | boolean>;
  onConfigChange: (next: Record<string, string | boolean>) => void;
  /** Settings of a plugin-served connector, rendered from its `settingsSchema`. */
  pluginSettings?: Record<string, unknown>;
  onPluginSettingsChange?: (next: Record<string, unknown>) => void;
  googleSheetsLinks: string;
  googleSheetsError: string | null;
  onGoogleSheetsLinksChange: (next: string) => void;
  workspaceServices?: GoogleWorkspaceServiceSelection;
  onWorkspaceServicesChange?: (next: GoogleWorkspaceServiceSelection) => void;
  submitting: boolean;
  /**
   * Builds the one Advanced disclosure this screen has (PAP-659 C0). The key
   * step contributes its own settings to it rather than opening a second one.
   */
  renderDefaults?: (extra?: ReactNode, forceOpen?: boolean) => ReactNode;
  onBack: () => void;
  onConnect: () => void;
}) {
  const methods = useMemo(
    () => connectionMethodsForCredentialSource(entry, credentialSource),
    [credentialSource, entry],
  );
  const method = methodKey
    ? methods.find((candidate) => candidate.key === methodKey) ?? null
    : recommendedSetupConnectionMethod(methods);
  const capabilityGroups = useMemo(() => {
    if (!methods.some((candidate) => candidate.capabilityProfile)) return [];
    return Array.from(methods.reduce((groups, candidate) => {
      const key = candidate.capabilityProfile?.key ?? candidate.key;
      const existing = groups.get(key);
      if (existing) {
        existing.methods.push(candidate);
      } else {
        groups.set(key, {
          key,
          label: candidate.capabilityProfile?.label ?? candidate.label ?? candidate.key,
          description: candidate.capabilityProfile?.description ?? candidate.whenToUse,
          methods: [candidate],
        });
      }
      return groups;
    }, new Map<string, {
      key: string;
      label: string;
      description: string;
      methods: ConnectionMethodDef[];
    }>()),
    ).map(([, group]) => group);
  }, [methods]);
  const selectedMethodCapabilityKey = method?.capabilityProfile?.key ?? method?.key ?? "";
  const capabilityGroupKeys = capabilityGroups.map((group) => group.key).join("|");
  const [capabilityKey, setCapabilityKey] = useState(
    selectedMethodCapabilityKey
      || recommendedSetupConnectionMethod(methods)?.capabilityProfile?.key
      || (capabilityGroups.length === 1 ? capabilityGroups[0]!.key : ""),
  );
  useEffect(() => {
    if (selectedMethodCapabilityKey) {
      setCapabilityKey(selectedMethodCapabilityKey);
      return;
    }
    setCapabilityKey((current) => {
      if (capabilityGroups.some((group) => group.key === current)) return current;
      return recommendedSetupConnectionMethod(methods)?.capabilityProfile?.key
        || (capabilityGroups.length === 1 ? capabilityGroups[0]!.key : "");
    });
  }, [capabilityGroupKeys, capabilityGroups, methods, selectedMethodCapabilityKey]);
  const capabilityMethods = capabilityGroups.length > 1
    ? capabilityGroups.find((group) => group.key === capabilityKey)?.methods ?? []
    : methods;
  const fields = (method?.credentialFields ?? []).map((field) => ({
    ...field,
    configPath: credentialConfigPath(field, method),
    helpUrl: method?.consoleLinks?.keys ?? method?.consoleLinks?.docs ?? "",
  }));
  const vercelReview = method?.credentialSources?.vercelConnect ?? null;
  const usingVercel = credentialSource === "vercel_connect";
  const allFilled = usingVercel || fields.every(
    (f) => f.required === false || (values[f.configPath]?.trim().length ?? 0) > 0,
  );
  const acceptsCustomerOAuthClient = connectionMethodAcceptsCustomerOAuthClient(method);
  const customerOAuthClientRequired = acceptsCustomerOAuthClient
    && !connectionMethodSupportsAutomaticOAuth(method);
  const oauthClientFilled = usingVercel || !customerOAuthClientRequired || (
    oauthClientId.trim().length > 0
    && (!method?.oauthClientSecretRequired || canReuseOAuthClientSecret || oauthClientSecret.trim().length > 0)
  );
  const vercelConnectorFilled = !usingVercel || vercelConnector.trim().length > 0;
  const oauthCallbackUrl = method?.auth === "oauth" && acceptsCustomerOAuthClient
    ? serverCallbackUrl
    : null;
  const allConfigFields = [...(method?.tenantFields ?? []), ...(method?.extensionFields ?? [])];
  const configFields = allConfigFields.filter((field) => !field.hidden);
  const standardConfigFields = configFields.filter((field) => field.advanced !== true);
  const advancedConfigFields = configFields.filter((field) => field.advanced === true);
  const pluginSettingsErrors = method?.settingsSchema
    ? validateJsonSchemaForm(method.settingsSchema as JsonSchemaNode, pluginSettings)
    : {};
  const pluginSettingsValid = Object.keys(pluginSettingsErrors).length === 0;
  const configFilled = pluginSettingsValid && allConfigFields.every((field) => {
    if (!field.required) return true;
    const value = configValues[field.key];
    return typeof value === "boolean" || (typeof value === "string" && value.trim().length > 0);
  });
  const alternativeKeys = method?.configRequirements?.atLeastOneOf ?? [];
  const configRequirementMet = alternativeKeys.length === 0 || alternativeKeys.some((key) => {
    const value = configValues[key];
    return typeof value === "string" && value.trim().length > 0;
  });
  const hasCapabilitySelection = capabilityGroups.length <= 1 || Boolean(capabilityKey);
  const hasMethodSelection = hasCapabilitySelection
    && (capabilityMethods.length <= 1 ? Boolean(method) : Boolean(methodKey));
  const robotEmail = entry.availability?.robotEmail ?? null;
  const unavailable = entry.availability?.available === false;
  const optionalCustomerOAuthClient = !usingVercel
    && acceptsCustomerOAuthClient
    && !customerOAuthClientRequired;
  const hasAlternateMethods = capabilityGroups.length > 1 || capabilityMethods.length > 1;
  const capabilitySelection = capabilityGroups.length > 1 ? (
    <div>
      <label className="text-sm font-medium text-foreground">What should Paperclip be able to do?</label>
      <RadioCardGroup
        ariaLabel={`Access level for ${entry.name}`}
        className="mt-2"
        value={capabilityKey}
        onValueChange={(nextKey) => {
          const nextGroup = capabilityGroups.find((group) => group.key === nextKey);
          if (!nextGroup) return;
          setCapabilityKey(nextKey);
          onMethodChange(getRecommendedConnectionMethod(nextGroup.methods));
        }}
        options={capabilityGroups.map((group) => ({
          value: group.key,
          title: group.label,
          description: group.description,
        }))}
      />
      {!capabilityKey && <p className="mt-2 text-xs text-muted-foreground">Choose an access level to continue.</p>}
    </div>
  ) : null;
  const managedOAuthMethod = capabilityMethods.find((candidate) =>
    candidate.oauthStrategy === "paperclip_cloud_connector",
  );
  const customerOAuthMethod = managedOAuthMethod && capabilityMethods.find((candidate) =>
    connectionMethodAcceptsCustomerOAuthClient(candidate)
    && !connectionMethodSupportsAutomaticOAuth(candidate),
  );
  const usingCustomOAuth = method?.key === customerOAuthMethod?.key;
  const customOAuthFieldsId = useId();
  const authenticationSelection = managedOAuthMethod && customerOAuthMethod && capabilityMethods.length === 2 ? (
    <Button
      type="button"
      variant="link"
      className="h-auto p-0 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
      aria-expanded={usingCustomOAuth}
      aria-controls={customOAuthFieldsId}
      disabled={submitting}
      onClick={() => onMethodChange(usingCustomOAuth ? managedOAuthMethod : customerOAuthMethod)}
    >
      {usingCustomOAuth ? "Use Paperclip instead" : `Use your own ${isGoogleWorkspaceConnectorProfileId(managedOAuthMethod.connectorProfile ?? "") ? "Google" : entry.name} OAuth app`}
    </Button>
  ) : capabilityMethods.length > 1 ? (
    // PAP-659 C1: the ranked default is already selected. This stays as the
    // way to pick something else, one disclosure away, rather than a question
    // the screen opens with.
    <div>
      <label className="text-sm font-medium text-foreground">How do you want to connect?</label>
      <RadioCardGroup
        ariaLabel={`How to connect ${entry.name}`}
        className="mt-2"
        value={methodKey}
        onValueChange={(nextKey) => {
          const nextMethod = capabilityMethods.find((candidate) => candidate.key === nextKey);
          if (nextMethod) onMethodChange(nextMethod);
        }}
        options={capabilityMethods.map((candidate) => ({
          value: candidate.key,
          title: candidate.label ?? (candidate.auth === "oauth" ? `Sign in with ${entry.name}` : "Use an API key"),
        }))}
      />
      {!method && <p className="mt-2 text-xs text-muted-foreground">Choose a connection method to continue.</p>}
    </div>
  ) : null;
  const hasAdvancedSettings = advancedConfigFields.length > 0
    || optionalCustomerOAuthClient
    || hasAlternateMethods;
  // Keep the disclosure open when what is inside it is load-bearing right now:
  // a non-default method in use, or a selection the connector still needs.
  const forceAdvancedOpen = usingCustomOAuth || !hasMethodSelection;
  const advancedSettings = hasAdvancedSettings ? (
    <div className="space-y-6">
      {capabilitySelection}
      {authenticationSelection}
      {advancedConfigFields.map((field) => (
        <MethodConfigField
          key={field.key}
          field={field}
          value={configValues[field.key]}
          onChange={(value) => onConfigChange({ ...configValues, [field.key]: value })}
        />
      ))}
      {optionalCustomerOAuthClient ? (
        <OAuthClientFields
          entry={entry}
          method={method!}
          callbackUrl={oauthCallbackUrl}
          clientId={oauthClientId}
          onClientIdChange={onOAuthClientIdChange}
          clientSecret={oauthClientSecret}
          onClientSecretChange={onOAuthClientSecretChange}
          required={false}
        />
      ) : null}
    </div>
  ) : null;
  const defaults = renderDefaults?.(advancedSettings, forceAdvancedOpen) ?? null;

  if (isGoogleSheetsRobotMethod(entry, method)) {
    const parsed = parseGoogleSheetIds(googleSheetsLinks);
    const canConnect = settingsValid && !unavailable && Boolean(robotEmail) && googleSheetsLinks.trim().length > 0;
    return (
      <div className="mx-auto max-w-xl">
        <div className="space-y-6">
          {capabilitySelection}

          {robotEmail ? (
            <div>
              <label className="text-sm font-medium text-foreground">Share each sheet with this email</label>
              <div className="mt-2 flex min-w-0 flex-col gap-2 sm:flex-row">
                <div
                  title={robotEmail}
                  className="min-h-11 min-w-0 flex-1 rounded-md border border-input bg-muted/40 px-3 py-2.5 font-mono text-xs leading-tight text-foreground break-all"
                >
                  {robotEmail}
                </div>
                <CopyValueButton value={robotEmail} ariaLabel="Copy sharing email" />
              </div>
              <p className="mt-2 text-xs text-muted-foreground">
                In Google Sheets, click Share and add this email as an Editor. Then paste the sheet links below.
              </p>
            </div>
          ) : (
            <div className="rounded-lg bg-muted/50 p-4 text-sm text-muted-foreground">
              Google Sheets is not available on this instance yet.
            </div>
          )}

          <div>
            <label className="text-sm font-medium text-foreground">Paste links to the sheets you shared</label>
            <Textarea
              value={googleSheetsLinks}
              onChange={(e) => onGoogleSheetsLinksChange(e.target.value)}
              placeholder="https://docs.google.com/spreadsheets/d/..."
              className="mt-2 min-h-28"
            />
            <div className="mt-2 text-xs text-muted-foreground">
              {parsed.ids.length > 0
                ? `${parsed.ids.length} ${parsed.ids.length === 1 ? "sheet" : "sheets"} ready to connect.`
                : "Paste one link per line. Both .../edit and .../edit#gid=... links work."}
            </div>
            {googleSheetsError && <div className="mt-2 text-xs text-destructive">{googleSheetsError}</div>}
          </div>
        </div>

        {defaults}

        <div className="mt-8 flex items-center justify-between">
          <Button variant="ghost" onClick={onBack} disabled={submitting}>
            Back
          </Button>
          <Button onClick={onConnect} disabled={submitting || !canConnect}>
            {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {submitting ? "Checking…" : "Connect"}
          </Button>
        </div>
      </div>
    );
  }

  const managedAsana = method?.connectorProfile === "asana.mcp";
  const requirementsUrl = managedAsana ? null : method?.consoleLinks?.docs ?? entry.docsUrl;
  const [oauthClientEditedByUser, setOauthClientEditedByUser] = useState(false);
  const [oauthClientFromAgent, setOauthClientFromAgent] = useState(false);
  useEffect(() => {
    setOauthClientEditedByUser(false);
    setOauthClientFromAgent(false);
  }, [entry.slug]);

  const handleAgentOAuthClientReceived = useCallback(
    (client: { clientId: string; clientSecret: string | null }) => {
      if (oauthClientEditedByUser) return;
      setOauthClientFromAgent(true);
      onOAuthClientIdChange(client.clientId);
      if (client.clientSecret !== null) {
        onOAuthClientSecretChange(client.clientSecret);
      }
    },
    [oauthClientEditedByUser, onOAuthClientIdChange, onOAuthClientSecretChange],
  );

  const closedBetaGoogleWorkspace = entry.slug === GOOGLE_WORKSPACE_CLOSED_BETA_SLUG;
  const selfHostedGoogleClient = selfHostedGoogleApp && connectionMethodAcceptsCustomerOAuthClient(method);
  const googleAgentSetupClient = (selfHostedGoogleClient || closedBetaGoogleWorkspace)
    && connectionMethodAcceptsCustomerOAuthClient(method);
  const inlineWorkspaceServices = googleAgentSetupClient && isGoogleWorkspaceUnifiedSlug(entry.slug)
    ? workspaceServices
    : undefined;
  const workspaceServicesReady = !inlineWorkspaceServices || Object.keys(inlineWorkspaceServices).length > 0;
  const selfHostedGoogleClientGuide = method?.consoleLinks?.docs ?? entry.docsUrl ?? null;

  return (
    <div className="mx-auto max-w-xl">
      {requirementsUrl ? (
        <div className="mb-4 flex justify-end">
          <a
            href={requirementsUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground"
          >
            Review requirements
            <ArrowUpRight className="h-3 w-3" />
          </a>
        </div>
      ) : null}

      <div className="space-y-6">
        {managedAsana ? (
          <p className="text-sm text-muted-foreground">Sign in with Asana to choose your workspace and connect it to Paperclip.</p>
        ) : null}
        {selfHostedGoogleClient && !closedBetaGoogleWorkspace ? (
          <InlineBanner tone="info">
            {GOOGLE_SIGN_IN_CLOUD_ONLY_MESSAGE}
            {selfHostedGoogleClientGuide ? (
              <>
                {" "}
                <a
                  href={selfHostedGoogleClientGuide}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-2"
                >
                  How to set up a Google OAuth client
                  <ArrowUpRight className="h-3 w-3" />
                </a>
              </>
            ) : null}
          </InlineBanner>
        ) : null}
        {method?.capabilityProfile && (
          <p className="text-sm text-muted-foreground">
            {method.capabilityProfile.label}: {method.capabilityProfile.description}
          </p>
        )}
        {usingVercel && vercelReview && vercelConnectAvailability ? (
          <div className="space-y-4 rounded-lg border border-border p-4">
            <div>
              <div className="text-sm font-medium text-foreground">Create or attach the connector in Vercel</div>
              <p className="mt-1 text-xs text-muted-foreground">
                Paperclip does not copy Vercel’s setup forms. Finish connector setup there, then paste its UID below.
              </p>
              <a
                href={vercelConnectAvailability.manageUrl}
                target="_blank"
                rel="noreferrer"
                className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-foreground underline underline-offset-2"
              >
                Open Vercel Connect
                <ArrowUpRight className="h-3 w-3" />
              </a>
            </div>
            <div>
              <label className="text-sm font-medium text-foreground" htmlFor="vercel-connect-connector">
                Connector UID or ID
              </label>
              <Input
                id="vercel-connect-connector"
                value={vercelConnector}
                onChange={(event) => onVercelConnectorChange(event.target.value)}
                autoComplete="off"
                placeholder="service/my-connector or scl_…"
                className="mt-2 h-11 font-mono"
              />
              <p className="mt-2 text-xs text-muted-foreground">
                Paperclip validates the connector and stores only its reference and redacted verification metadata.
              </p>
            </div>
          </div>
        ) : null}

        {error ? (
          <div role="alert" className="space-y-2">
            <InlineBanner tone="danger">{error}</InlineBanner>
            {authorizationUrl ? (
              <div>
                <Button type="button" variant="outline" size="sm" asChild>
                  <a href={authorizationUrl} target="_blank" rel="noopener noreferrer" onClick={onOpenAuthorization}>
                    Open sign-in in a new tab
                  </a>
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}

        {method?.settingsSchema && onPluginSettingsChange ? (
          <JsonSchemaForm
            schema={method.settingsSchema as JsonSchemaNode}
            values={pluginSettings}
            onChange={onPluginSettingsChange}
            errors={pluginSettingsErrors}
            disabled={submitting}
          />
        ) : null}

        {standardConfigFields.map((field) => (
          <MethodConfigField
            key={field.key}
            field={field}
            value={configValues[field.key]}
            onChange={(value) => onConfigChange({ ...configValues, [field.key]: value })}
          />
        ))}


        {!usingVercel && method?.auth === "oauth" && customerOAuthClientRequired ? (
          <div id={customOAuthFieldsId} role="region" aria-label="Your OAuth app">
            {googleAgentSetupClient ? (
              <GoogleOAuthAgentSetup
                entry={entry}
                method={method}
                callbackUrl={oauthCallbackUrl}
                companyId={companyId}
                onAgentOAuthClientReceived={handleAgentOAuthClientReceived}
                alphaNotice={closedBetaGoogleWorkspace ? GOOGLE_WORKSPACE_CLOSED_BETA_ALPHA_NOTICE : null}
                workspaceServices={inlineWorkspaceServices}
                onWorkspaceServicesChange={inlineWorkspaceServices ? onWorkspaceServicesChange : undefined}
                hasCredentials={
                  !oauthClientFromAgent
                  && (oauthClientId.trim().length > 0 || oauthClientSecret.trim().length > 0)
                }
                error={error}
                manualFields={
                  <OAuthClientFields
                    entry={entry}
                    method={method}
                    callbackUrl={oauthCallbackUrl}
                    clientId={oauthClientId}
                    onClientIdChange={(next) => {
                      setOauthClientEditedByUser(true);
                      setOauthClientFromAgent(false);
                      onOAuthClientIdChange(next);
                    }}
                    clientSecret={oauthClientSecret}
                    onClientSecretChange={(next) => {
                      setOauthClientEditedByUser(true);
                      setOauthClientFromAgent(false);
                      onOAuthClientSecretChange(next);
                    }}
                    required
                  />
                }
              />
            ) : (
              <OAuthClientFields
                entry={entry}
                method={method}
                callbackUrl={oauthCallbackUrl}
                clientId={oauthClientId}
                onClientIdChange={onOAuthClientIdChange}
                clientSecret={oauthClientSecret}
                onClientSecretChange={onOAuthClientSecretChange}
                required
              />
            )}
          </div>
        ) : null}

        {usingVercel || !method || fields.length === 0 ? null : (
          fields.map((field) => (
            <div key={field.configPath}>
              <label className="text-sm font-medium text-foreground">
                {credentialFieldLabel(entry.name, field.label, fields.length)}
              </label>
              <Input
                type={field.type === "text" && field.secret === false ? "text" : "password"}
                aria-label={credentialFieldLabel(entry.name, field.label, fields.length)}
                autoComplete="off"
                value={values[field.configPath] ?? ""}
                onChange={(e) => onChange({ ...values, [field.configPath]: e.target.value })}
                placeholder={field.type === "text" && field.secret === false ? field.placeholder : "••••••••••••••••"}
                className="mt-2 h-11 font-mono"
              />
              {field.helperMd && <p className="mt-2 text-xs text-muted-foreground">
                {field.helperMd}
              </p>}
              {field.helpUrl && (
                <a
                  href={field.helpUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-foreground underline underline-offset-2"
                >
                  Where do I find this?
                  <ArrowUpRight className="h-3 w-3" />
                </a>
              )}
            </div>
          ))
        )}

      </div>

      {defaults}

      <div className="mt-8 flex items-center justify-between">
        <Button variant="ghost" onClick={onBack} disabled={submitting}>
          Back
        </Button>
        <Button onClick={onConnect} disabled={submitting || !settingsValid || !hasMethodSelection || !allFilled || !oauthClientFilled || !vercelConnectorFilled || !configFilled || !configRequirementMet || !workspaceServicesReady}>
          {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {submitting
            ? "Checking…"
            : usingVercel
              ? method?.auth === "oauth" ? "Validate and continue" : "Validate and connect"
              : method?.auth === "oauth"
                ? entry.slug === "github" ? "Continue to GitHub" : "Continue to sign in"
                : "Connect"}
        </Button>
      </div>
    </div>
  );
}

/**
 * The Copy button beside a value the operator has to paste into another
 * product's console. Both of those values are long and opaque, so the button
 * has to say whether the clipboard actually took it.
 */
function CopyValueButton({ value, ariaLabel, label = "Copy" }: { value: string; ariaLabel: string; label?: string }) {
  const { copied, failed, copy } = useCopyAction();
  return (
    <Button
      type="button"
      variant="outline"
      className="shrink-0"
      aria-label={ariaLabel}
      onClick={() => void copy(value)}
    >
      {copied ? <Check className="mr-2 h-4 w-4" /> : <Copy className="mr-2 h-4 w-4" />}
      {copied ? "Copied" : failed ? "Copy failed" : label}
    </Button>
  );
}

// Keep these requested capabilities optional at Slack consent for apps
// created from this template. Search and posting do not need them.
const SLACK_OPTIONAL_TOOL_SCOPES = new Set([
  "im:history", "mpim:history", "search:read.im", "search:read.mpim",
  "canvases:read", "canvases:write", "lists:read", "lists:write", "files:read", "files:write",
]);

function OAuthClientFields({
  entry,
  method,
  callbackUrl,
  clientId,
  onClientIdChange,
  clientSecret,
  onClientSecretChange,
  required,
}: {
  entry: AppDefinition;
  method: ConnectionMethodDef;
  callbackUrl: string | null;
  clientId: string;
  onClientIdChange: (next: string) => void;
  clientSecret: string;
  onClientSecretChange: (next: string) => void;
  required: boolean;
}) {
  const isSlackMcp = entry.slug === "slack" && method.key === "mcp-oauth";
  const userScopes = method.defaults?.scopesHint;
  const heading = isSlackMcp ? "Set up Slack search and posting"
    : !required ? "Use your own OAuth app"
    : method.oauthClientSecretRequired ? "Your OAuth app"
    : `${entry.name} needs its own OAuth app`;
  const guidance = isSlackMcp ? "Use one Slack app for this setup. Each Slack account signs in separately."
    : method.oauthClientSecretRequired ? method.guidanceMd
    : required ? `${entry.name} does not let Paperclip register itself automatically, so this connector needs an OAuth app you create. Add the callback URL below in ${entry.name}, then paste the client details back here.`
    : `Register Paperclip's callback URI in ${entry.name}, then enter the customer-owned client details.`;
  const slackManifest = isSlackMcp && callbackUrl && userScopes?.length
    ? JSON.stringify({
        display_information: { name: "Paperclip Slack Tools" },
        oauth_config: {
          redirect_urls: [callbackUrl],
          scopes: {
            user: userScopes,
            user_optional: userScopes.filter((scope) => SLACK_OPTIONAL_TOOL_SCOPES.has(scope)),
          },
        },
        settings: { is_mcp_enabled: true },
      }, null, 2)
    : null;
  return (
    <div className="space-y-4 rounded-lg border border-border p-4">
      <div>
        <div className="text-sm font-medium text-foreground">
          {heading}
        </div>
        {/*
          When these fields are required it is a provider limitation, not a step
          Paperclip chose to add. Say so, so the extra work reads as the
          exception it is rather than as this connector's normal path.
        */}
        <p className="mt-1 text-xs text-muted-foreground">
          {guidance}
        </p>
        {required && !method.oauthClientSecretRequired && method.guidanceMd && (!isSlackMcp || !slackManifest) ? (
          <p className="mt-2 text-xs text-muted-foreground">{method.guidanceMd}</p>
        ) : null}
        {method.consoleLinks?.register ? (
          <a
            href={method.consoleLinks.register}
            target="_blank"
            rel="noreferrer"
            className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-foreground underline underline-offset-2"
          >
            Open {entry.name} app settings
            <ArrowUpRight className="h-3 w-3" />
          </a>
        ) : null}
      </div>
      {slackManifest ? (
        <div className="space-y-2 text-xs text-muted-foreground">
          <p>New app? In Slack, select Create New App → From an app manifest. Select your workspace and paste this JSON. It sets the callback URL, user permissions, and MCP setting for you.</p>
          <CopyValueButton value={slackManifest} ariaLabel="Copy Slack app manifest" label="Copy Slack app manifest" />
          <p>Already have an app for this Paperclip instance? Reuse it. In Slack, open Basic Information → App Credentials, then paste the Client ID and Client Secret below.</p>
          <p>In Slack’s approval window, check that you’re signed in to the account you want to connect. Use Edit permissions to decline optional access.</p>
        </div>
      ) : null}
      {callbackUrl ? (
        <div>
          <label className="text-sm font-medium text-foreground">Paperclip callback URL</label>
          <div className="mt-2 flex min-w-0 flex-col gap-2 sm:flex-row">
            <div
              title={callbackUrl}
              className="min-h-11 min-w-0 flex-1 rounded-md border border-input bg-muted/40 px-3 py-2.5 font-mono text-xs leading-tight text-foreground break-all"
            >
              {callbackUrl}
            </div>
            <CopyValueButton value={callbackUrl} ariaLabel="Copy callback URL" />
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            Add this exact URL to {entry.name} before continuing. It must match the authorization request.
          </p>
        </div>
      ) : null}
      <div>
        <label className="text-sm font-medium text-foreground" htmlFor="curated-oauth-client-id">
          Client ID
        </label>
        <Input
          id="curated-oauth-client-id"
          value={clientId}
          onChange={(event) => onClientIdChange(event.target.value)}
          autoComplete="off"
          placeholder={required ? "Required" : "Optional"}
          className="mt-2 h-11 font-mono"
        />
      </div>
      <div>
        <label className="text-sm font-medium text-foreground" htmlFor="curated-oauth-client-secret">
          Client secret
        </label>
        <Input
          id="curated-oauth-client-secret"
          type="password"
          value={clientSecret}
          onChange={(event) => onClientSecretChange(event.target.value)}
          autoComplete="off"
          placeholder={method.oauthClientSecretRequired ? "Required" : "Optional for public clients"}
          className="mt-2 h-11 font-mono"
        />
      </div>
    </div>
  );
}

function MethodConfigField({
  field,
  value,
  onChange,
}: {
  field: FieldDef;
  value: string | boolean | undefined;
  onChange: (value: string | boolean) => void;
}) {
  if (field.type === "checkbox") {
    return (
      <div className="flex items-start justify-between gap-4 rounded-lg border border-border p-4">
        <div>
          <div className="text-sm font-medium text-foreground">{field.label}</div>
          {field.helperMd && <div className="mt-1 text-xs text-muted-foreground">{field.helperMd}</div>}
        </div>
        <ToggleSwitch checked={value === true} onCheckedChange={onChange} />
      </div>
    );
  }
  return (
    <div>
      <label className="text-sm font-medium text-foreground">{field.label}</label>
      {field.type === "textarea" ? (
        <Textarea
          value={typeof value === "string" ? value : ""}
          onChange={(event) => onChange(event.target.value)}
          placeholder={field.placeholder}
          aria-label={field.label}
          className={cn("mt-2 min-h-24", field.secret && "font-mono text-xs")}
        />
      ) : field.type === "select" ? (
        <select
          value={typeof value === "string" ? value : ""}
          onChange={(event) => onChange(event.target.value)}
          className="mt-2 h-11 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30"
        >
          <option value="" disabled>Select an option</option>
          {(field.options ?? []).map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      ) : (
        <Input
          value={typeof value === "string" ? value : ""}
          onChange={(event) => onChange(event.target.value)}
          placeholder={field.placeholder}
          aria-label={field.label}
          maxLength={field.validation?.maxLength}
          className="mt-2 h-11"
        />
      )}
      {field.required && (typeof value !== "string" || !value.trim()) && <p className="mt-2 text-xs text-muted-foreground">{field.label} is required.</p>}
      {field.helperMd && <p className="mt-2 text-xs text-muted-foreground">{field.helperMd}</p>}
    </div>
  );
}

/**
 * Access step (PAP-17835 Surface A).
 *
 * Two binary questions, asked together and *before* any credential is entered,
 * so the reader understands the identity and the reach the secret is about to
 * get. Hick's Law: two choices, not a matrix. Both use full-row radio targets.
 */
export function AccessStep({ companyId, ...props }: Omit<Parameters<typeof AccessStepContent>[0], "agents" | "agentsLoading"> & { companyId: string }) {
  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
  });
  const agentsView = useQueryView(agentsQuery);
  return <AccessStepContent {...props} agents={(agentsQuery.data ?? []).filter((agent) => agent.status !== "terminated")} agentsLoading={agentsQuery.isLoading || agentsView.kind === "reconnecting"} />;
}

/** Shared Gmail access presentation; callers supply agents so review stories stay offline. */
export function AccessStepContent({
  agents: allAgents,
  agentsLoading = false,
  authKind,
  grantKinds,
  grantKind,
  setGrantKind,
  installChoice,
  setInstallChoice,
  installAgentIds,
  setInstallAgentIds,
  lockedAgentId,
  capabilities,
  githubIdentity = false,
  submitLabel,
  continuesToProvider = false,
  identityLoading = false,
  preserveAgentAccess = false,
  pending = false,
  /** Embedded in the Advanced disclosure: no wizard footer to press. */
  hideFooter = false,
  /** Embedded: drop the page-level width cap so it fits its container. */
  bare = false,
  flat = false,
  onBack,
  onContinue,
}: {
  agents: AgentMultiSelectOption[];
  agentsLoading?: boolean;
  authKind: ToolConnectionAuthKind;
  grantKinds?: ConnectionGrantKind[];
  grantKind: ConnectionGrantKind;
  setGrantKind: (kind: ConnectionGrantKind) => void;
  installChoice: "specific" | "all";
  setInstallChoice: (choice: "specific" | "all") => void;
  installAgentIds: Set<string>;
  setInstallAgentIds: (ids: Set<string>) => void;
  /** Task-hosted intents grant reach only to the agent that requested it. */
  lockedAgentId?: string;
  capabilities?: Pick<ToolConnectionCreateCapabilities, "canCreateOrganizationGrant" | "canSetCompanyInstall"> & {
    organizationGrantReason?: string | null;
    companyInstallReason?: string | null;
    editableAgentIds?: string[];
  } | null;
  githubIdentity?: boolean;
  submitLabel: string;
  /** Only show an external-handoff cue when this action starts provider OAuth. */
  continuesToProvider?: boolean;
  /** Wait for a durable OAuth connection before showing a reconnect identity. */
  identityLoading?: boolean;
  /** Reconnect changes credentials only; existing install reach stays intact. */
  preserveAgentAccess?: boolean;
  pending?: boolean;
  hideFooter?: boolean;
  bare?: boolean;
  flat?: boolean;
  onBack: () => void;
  onContinue: () => void;
}) {
  // "Only agents I choose" / "Just agents I pick" means agents this person may actually edit. When the server
  // has not told us, fall back to every live agent rather than an empty list —
  // an empty picker would read as "you have no agents".
  const editableAgentIds = capabilities?.editableAgentIds;
  const agents = editableAgentIds
    ? allAgents.filter((agent) => editableAgentIds.includes(agent.id))
    : allAgents;
  // Company-wide install is the connection creator's to give. When it is not
  // available the option stays visible and disabled with the reason, so the
  // scope stays legible instead of quietly disappearing.
  const canSetCompanyInstall = capabilities?.canSetCompanyInstall ?? true;
  const canCreateOrganizationGrant = capabilities?.canCreateOrganizationGrant ?? true;
  // A dedicated agent identity is an identity even without a credential.
  const needsIdentityChoice = authKind !== "none" || grantKind === "agent";
  const allowedGrantKinds = grantKinds ?? (["user", "organization"] satisfies ConnectionGrantKind[]);
  const identityChoiceAllowed = !needsIdentityChoice
    || grantKind === "user"
    || grantKind === "agent"
    || canCreateOrganizationGrant;
  const canContinue = identityChoiceAllowed && (preserveAgentAccess
    ? true
    : lockedAgentId
    ? installAgentIds.has(lockedAgentId)
    : grantKind === "agent"
    ? installChoice === "specific" && installAgentIds.size === 1
    : installChoice === "all"
    ? canSetCompanyInstall
    : installAgentIds.size > 0);
  const lockedAgentName = lockedAgentId
    ? allAgents.find((agent) => agent.id === lockedAgentId)?.name ?? "the requesting agent"
    : null;
  const identityHeading = githubIdentity
    ? "Connect GitHub as"
    : allowedGrantKinds.length === 1 && allowedGrantKinds[0] === "agent"
      ? "Who this connection acts as"
      : "Which humans can use this credential?";
  const agentAccessHeading = grantKind === "agent"
    ? githubIdentity ? "Which agent owns this GitHub account?" : "Which agent uses this connection?"
    : githubIdentity && grantKind === "user"
      ? "Which agents may use your GitHub when you’re responsible?"
      : githubIdentity
        ? "Which agents may use the shared GitHub account?"
        : "Which agents can use this connection?";
  const agentAccessLabel = githubIdentity ? agentAccessHeading : "Which agents can use this connection?";

  return (
    <div className={bare ? "" : "mx-auto max-w-2xl"}>
      <div className={flat ? undefined : "overflow-hidden rounded-xl border border-border bg-background"}>
        <div className="divide-y divide-border">
          <section className={flat ? "py-4" : "p-6"}>
            <h2 className="text-sm font-semibold text-foreground">{identityHeading}</h2>
            {githubIdentity && grantKind === "agent" ? (
              <p className="mt-2 text-sm text-muted-foreground">This agent uses this GitHub account for everyone’s work, instead of the person giving instructions.</p>
            ) : null}
            {identityLoading ? (
              <div className="mt-4 grid gap-2 sm:grid-cols-2" aria-label="Loading connection identity">
                <Skeleton className="h-20 w-full rounded-md" />
                <Skeleton className="h-20 w-full rounded-md" />
              </div>
            ) : needsIdentityChoice && allowedGrantKinds.length === 1 ? (
              <div className="mt-4 flex items-center gap-3 rounded-md border border-border p-4">
                {allowedGrantKinds[0] === "user" ? (
                  <UserRound className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                ) : allowedGrantKinds[0] === "agent" ? (
                  <Bot className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                ) : (
                  <UsersRound className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                )}
                <div>
                  <div className="text-sm font-medium text-foreground">
                    {allowedGrantKinds[0] === "user"
                      ? githubIdentity ? "My GitHub account" : "Just me"
                      : allowedGrantKinds[0] === "agent"
                        ? "A dedicated account for an agent"
                        : githubIdentity ? "Shared organization GitHub account (advanced)" : "Any human in the organization"}
                  </div>
                  {githubIdentity ? (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {allowedGrantKinds[0] === "user"
                        ? "Agents use it only for runs where you are the responsible person."
                        : allowedGrantKinds[0] === "agent"
                          ? "That agent always uses this account, regardless of who starts the run."
                          : "Eligible agents use one shared credential, regardless of who starts the run."}
                    </p>
                  ) : null}
                </div>
              </div>
            ) : needsIdentityChoice ? (
              <RadioCardGroup
                ariaLabel={githubIdentity ? identityHeading : "Which humans can use this credential?"}
                className="mt-4 sm:grid-cols-2"
                value={grantKind}
                onValueChange={(next) => {
                  const kind = next as ConnectionGrantKind;
                  setGrantKind(kind);
                  if (kind === "agent") {
                    setInstallChoice("specific");
                    if (installAgentIds.size > 1) setInstallAgentIds(new Set([[...installAgentIds][0]!]));
                  }
                }}
                options={[
                  {
                    value: "user",
                    title: githubIdentity ? "My GitHub account" : "Just me",
                    description: githubIdentity
                      ? "Agents use it only for runs where you are the responsible person."
                      : undefined,
                    icon: <UserRound className="h-4 w-4" aria-hidden="true" />,
                  },
                  {
                    value: "agent",
                    title: "A dedicated account for an agent",
                    description: githubIdentity
                      ? "That agent always uses this account, regardless of who starts the run."
                      : undefined,
                    icon: <Bot className="h-4 w-4" aria-hidden="true" />,
                  },
                  {
                    value: "organization",
                    title: githubIdentity ? "Shared organization GitHub account (advanced)" : "Any human in the organization",
                    description: githubIdentity
                      ? "Eligible agents use one shared credential, regardless of who starts the run."
                      : undefined,
                    icon: <UsersRound className="h-4 w-4" aria-hidden="true" />,
                    accessibleLabel: canCreateOrganizationGrant
                      ? githubIdentity ? "Shared organization GitHub account (advanced)" : "Any human in the organization"
                      : `${githubIdentity ? "Shared organization GitHub account (advanced)" : "Any human in the organization"}. Unavailable: ${capabilities?.organizationGrantReason ??
                        "Only a connection manager can share this credential with the organization."}`,
                    tooltip: canCreateOrganizationGrant
                      ? undefined
                      : capabilities?.organizationGrantReason ??
                        "Only a connection manager can share this credential with the organization.",
                    disabled: !canCreateOrganizationGrant,
                  },
                ].filter((option) => allowedGrantKinds.includes(option.value as ConnectionGrantKind))}
              />
            ) : (
              // A connection with no credential has no identity to choose, so
              // asking would be a meaningless decision.
              <p className="mt-4 text-sm text-muted-foreground">No identity required</p>
            )}
          </section>

          <section className={flat ? "py-4" : "p-6"}>
            <h2 className="text-sm font-semibold text-foreground">{agentAccessHeading}</h2>
            {preserveAgentAccess ? (
              <div className="mt-4 flex items-start gap-3 rounded-md border border-border bg-muted/40 p-4">
                <UsersRound className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                <div>
                  <div className="text-sm font-medium text-foreground">Existing agent access stays the same</div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Reconnecting replaces the credential without changing which agents can use it.
                  </p>
                </div>
              </div>
            ) : lockedAgentId ? (
              <p className="mt-2 text-sm text-muted-foreground">
                This task grants access only to <span className="font-medium text-foreground">{lockedAgentName}</span>.
                Existing connection access is left unchanged.
              </p>
            ) : (
              grantKind === "agent" ? (
                <p className="mt-2 text-sm text-muted-foreground">Choose exactly one agent. This identity cannot be shared with other agents.</p>
              ) : <RadioCardGroup
                ariaLabel={agentAccessLabel}
                className="mt-4 sm:grid-cols-2"
                value={installChoice}
                onValueChange={(next) => setInstallChoice(next as "specific" | "all")}
                options={[
                  {
                    value: "specific",
                    title: githubIdentity ? "Only agents I choose" : "Just agents I pick",
                    description: githubIdentity
                      ? grantKind === "user"
                        ? "Only selected agents may use your GitHub when you’re responsible."
                        : "Only selected agents may use the shared account."
                      : undefined,
                    icon: <Bot className="h-4 w-4" aria-hidden="true" />,
                  },
                  {
                    value: "all",
                    title: "Any agent",
                    description: githubIdentity
                      ? grantKind === "user"
                        ? "Every agent may use your GitHub when you’re responsible."
                        : "Every agent may use the shared account."
                      : undefined,
                    icon: <BotGroupIcon />,
                    accessibleLabel: canSetCompanyInstall
                      ? "Any agent"
                      : `Any agent. Unavailable: ${capabilities?.companyInstallReason ??
                        "Only someone who can configure this connection can choose this."}`,
                    tooltip: canSetCompanyInstall
                      ? undefined
                      : capabilities?.companyInstallReason ??
                        "Only someone who can configure this connection can choose this.",
                    disabled: !canSetCompanyInstall,
                  },
                ]}
              />
            )}
            {!preserveAgentAccess && !lockedAgentId && (installChoice === "specific" || grantKind === "agent") ? (
              <div className="mt-3">
                <AgentMultiSelect
                  agents={agents}
                  selectedAgentIds={installAgentIds}
                  onChange={(next) => setInstallAgentIds(
                    grantKind === "agent" && next.size > 1 ? new Set([[...next].at(-1)!]) : next,
                  )}
                  loading={agentsLoading}
                  emptyMessage="You cannot edit any agents yet."
                  showSelectionPreview={false}
                />
              </div>
            ) : null}
          </section>
        </div>
      </div>

      {/* Mobile stacks actions full-width with the primary action first in
          reading order; desktop keeps Back on the left. */}
      {hideFooter ? null : <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
        <Button variant="ghost" className="w-full sm:w-auto" onClick={onBack} disabled={pending}>
          Back
        </Button>
        <Button
          className="w-full sm:w-auto"
          onClick={onContinue}
          disabled={!canContinue || identityLoading || pending}
        >
          {pending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
          {submitLabel}
          {!pending && continuesToProvider ? <ArrowUpRight className="h-4 w-4" aria-hidden="true" /> : null}
        </Button>
      </div>}
    </div>
  );
}

/**
 * The stated default (PAP-659 C0).
 *
 * The Access step used to ask two questions whose answers were already correct
 * on arrival. Instead of asking, the resolved answer is printed in one line
 * above the primary action and repeated on the completion screen, so the reach
 * being granted is said twice on the happy path without costing a click.
 */
export function connectionDefaultSummarySentence(input: {
  grantKind: ConnectionGrantKind;
  authKind: ToolConnectionAuthKind;
  installChoice: "specific" | "all";
  installCount: number;
  lockedAgentId?: string | null;
  preserveAgentAccess?: boolean;
}): string {
  const identity = input.authKind === "none"
    ? "No sign-in needed"
    : input.grantKind === "user"
      ? "Connects as you"
      : input.grantKind === "agent"
        ? "Connects as a dedicated agent account"
        : "Connects for everyone in your organization";
  const reach = input.preserveAgentAccess
    ? "agent access stays as it is"
    : input.lockedAgentId
      ? "available to the agent that asked for it"
      : input.grantKind === "agent"
        ? input.installCount === 1 ? "available only to the chosen agent" : "choose the one agent that uses it"
      : input.installChoice === "all"
        ? "available to all agents"
        : input.installCount === 0
          ? "no agents selected yet"
          : `available to ${input.installCount} selected ${input.installCount === 1 ? "agent" : "agents"}`;
  return `${identity}, ${reach}.`;
}

/**
 * The stated default plus the collapsed Change disclosure that replaced the
 * Access step. It sits in the same place on every connector and never blocks
 * the primary action: opening it is optional, and everything inside it can
 * also be changed on the Permissions tab after connecting.
 */
export function ConnectionAccessDefaults({
  companyId,
  agents,
  sentence,
  notice,
  extra,
  flat = false,
  forceOpen = false,
  disabled = false,
  ...accessProps
}: Omit<Parameters<typeof AccessStepContent>[0], "agents" | "agentsLoading" | "submitLabel" | "onBack" | "onContinue" | "pending" | "continuesToProvider" | "hideFooter" | "bare"> & {
  companyId: string;
  /**
   * Supplied by callers that already hold the agent list — design specimens and
   * review stories, which must not reach the network. Omitted in the product,
   * where the disclosure fetches its own.
   */
  agents?: AgentMultiSelectOption[];
  sentence: string;
  /** Shown when the resolved default genuinely cannot apply. Never a step. */
  notice?: string[];
  /**
   * Connector-specific advanced settings — alternate methods, access level,
   * provider config, a customer-owned OAuth client. They share this one
   * disclosure rather than opening a second one on the same screen.
   */
  extra?: ReactNode;
  /** Something inside is load-bearing right now, so do not hide it. */
  forceOpen?: boolean;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const expanded = open || forceOpen;
  const { installChoice, installAgentIds } = accessProps;
  const { selected, available } = useMemo(
    () => partitionCredentialAgents(flat && installChoice === "specific" ? agents ?? [] : [], installAgentIds),
    [flat, agents, installAgentIds, installChoice],
  );
  const editable = !disabled && !accessProps.lockedAgentId && !accessProps.preserveAgentAccess && accessProps.grantKind !== "agent";
  const ownerLabel = accessProps.grantKind === "organization" ? "Organization" : "You";

  return (
    <Collapsible open={expanded} onOpenChange={setOpen} className={flat ? "w-full" : "mt-6 rounded-lg border border-border bg-muted/30 px-4 py-3"}>
      <div className={cn("flex justify-between gap-x-3 gap-y-1", flat ? "items-baseline" : "flex-wrap items-baseline")}>
        <p className={cn("min-w-0 text-muted-foreground", flat ? "text-xs" : "text-sm")}>{sentence}</p>
        <CollapsibleTrigger asChild><Button
          type="button"
          variant="link"
          className="ml-auto h-auto shrink-0 p-0 text-xs font-semibold underline underline-offset-2"
          disabled={disabled}
        >
          {expanded && !forceOpen ? "Done" : "Change"}
        </Button></CollapsibleTrigger>
      </div>
      {flat && <div className="mt-2 flex flex-wrap items-center gap-1.5" role="group" aria-label="Credential access">
        <span className={cn(agentIdentityChipClass, "h-7")}>
          {accessProps.grantKind === "organization" ? <UsersRound className="size-4" /> : <UserRound className="size-4" />}
          {ownerLabel}
        </span>
        {installChoice === "all" && <span className={cn(agentIdentityChipClass, "h-7")}><Bot className="size-4" />Any agent</span>}
        {selected.map(agent => <span key={agent.id} className={cn(agentIdentityChipClass, "h-7")}>
          <AgentIdentityChipContent agent={agent} />
          {editable && <button type="button" aria-label={`Remove ${agent.name}`} className="shrink-0 rounded-sm p-0.5 text-muted-foreground hover:text-foreground" onClick={() => {
            const next = new Set(installAgentIds);
            next.delete(agent.id);
            accessProps.setInstallAgentIds(next);
          }}><X className="size-3" /></button>}
        </span>)}
        {editable && installChoice === "specific" && <AgentSelect addChip agents={available} value="" disabled={!available.length}
          triggerClassName="size-7 justify-center rounded-md border-dashed bg-transparent p-0 text-muted-foreground"
          onChange={id => accessProps.setInstallAgentIds(new Set(installAgentIds).add(id))} />}
      </div>}
      {(notice ?? []).map((reason) => (
        <p key={reason} className="mt-2 text-xs text-muted-foreground">{reason}</p>
      ))}
      <CollapsibleContent>
        <div className="mt-3 space-y-6">
          {extra}
          {agents
            ? <AccessStepContent flat={flat} {...accessProps} agents={agents} bare hideFooter submitLabel="" onBack={() => {}} onContinue={() => {}} />
            : <AccessStep flat={flat} {...accessProps} companyId={companyId} bare hideFooter submitLabel="" onBack={() => {}} onContinue={() => {}} />}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function BotGroupIcon() {
  return (
    <span className="relative block h-4 w-5" aria-hidden="true">
      <Bot className="absolute left-0 top-0 h-3.5 w-3.5" />
      <Bot className="absolute bottom-0 right-0 h-3.5 w-3.5" />
    </span>
  );
}

/**
 * Summary of what the Access step committed. Three lines, not badges: identity,
 * reach, and the existing action summary each said once.
 */
export function accessSummaryLines(input: {
  grantKind: ConnectionGrantKind;
  authKind: ToolConnectionAuthKind;
  installChoice: "specific" | "all";
  installCount: number;
  enabledCount: number;
}): Array<{ label: string; value: string }> {
  const identity = input.authKind === "none" && input.grantKind !== "agent"
    ? "No identity required"
    : input.grantKind === "user"
      ? "Your identity"
      : input.grantKind === "agent"
        ? "Dedicated agent identity"
      : "Organization identity";
  const availableTo = input.installChoice === "all"
    ? "Any agent"
    : `${input.installCount} selected ${input.installCount === 1 ? "agent" : "agents"}`;
  return [
    { label: "Identity", value: identity },
    { label: "Available to", value: availableTo },
    {
      label: "Actions",
      value: `${input.enabledCount} ${input.enabledCount === 1 ? "action" : "actions"} on`,
    },
  ];
}

function Radio({ selected }: { selected: boolean }) {
  return (
    <span
      className={cn(
        "mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2",
        selected ? "border-foreground" : "border-muted-foreground/40",
      )}
    >
      {selected && <span className="h-2 w-2 rounded-full bg-foreground" />}
    </span>
  );
}

export function ConnectionSetupCompletionScreen({
  appName,
  logoUrl,
  darkLogoUrl,
  summary,
  statedDefault,
  onChangeDefault,
  onDone,
}: {
  appName: string;
  logoUrl?: string | null;
  darkLogoUrl?: string | null;
  /** Identity / Available to / Actions, as three lines rather than badges. */
  summary: Array<{ label: string; value: string }>;
  /**
   * The same sentence the connect screen printed above its primary action, so
   * the reach that was granted is stated twice on the happy path (PAP-659 C0).
   */
  statedDefault?: string;
  /** Opens where the stated default can be changed; one-click connect never showed that choice beforehand. */
  onChangeDefault?: () => void;
  onDone: () => void;
}) {
  return (
    <div className="mx-auto max-w-md py-10 text-center">
      <div className={`mx-auto flex h-20 w-20 items-center justify-center rounded-full border-2 ${uiStyle("border-emerald-500 bg-emerald-500/10", "border-success/30 bg-success-surface")}`}>
        <Check className={uiStyle("h-9 w-9 text-emerald-600 dark:text-emerald-400", "h-9 w-9 text-success")} />
      </div>
      <div className="mt-6 flex items-center justify-center gap-2">
        <AppLogo name={appName} logoUrl={logoUrl} darkLogoUrl={darkLogoUrl} size={28} />
        <h2 className="text-2xl font-bold tracking-tight">{appName} is ready.</h2>
      </div>
      {statedDefault ? (
        <p className="mt-3 text-sm text-muted-foreground">
          {statedDefault}
          {onChangeDefault ? (
            <>
              {" "}
              <button type="button" className="font-medium text-foreground underline underline-offset-2" onClick={onChangeDefault}>
                Change
              </button>
            </>
          ) : null}
        </p>
      ) : null}
      <dl className="mx-auto mt-6 max-w-xs space-y-1 text-left">
        {summary.map((line) => (
          <div key={line.label} className="flex items-baseline justify-between gap-4">
            <dt className="text-xs font-medium text-muted-foreground">{line.label}</dt>
            <dd className="text-sm text-foreground">{line.value}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-8">
        <Button size="lg" className="px-10" onClick={onDone}>
          View connection
        </Button>
      </div>
    </div>
  );
}

function FallbackConnectionMethods({
  appName,
  methods,
  open,
  onOpenChange,
  onSelectMethod,
}: {
  appName: string;
  methods: readonly AppDefinition["methods"][number][];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelectMethod: (method: AppDefinition["methods"][number]) => void;
}) {
  if (methods.length === 0) return null;
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} className="mt-4">
      <CollapsibleTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="-ml-2 h-auto px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
        >
          <ChevronRight className={`mr-1 h-3.5 w-3.5 transition-transform ${open ? "rotate-90" : ""}`} />
          Advanced
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2.5 grid gap-2">
        {methods.map((candidate) => (
          <Button
            key={candidate.key}
            type="button"
            variant="outline"
            className="h-auto w-full flex-col items-start justify-start gap-1 whitespace-normal px-3.5 py-2.5 text-left"
            onClick={() => onSelectMethod(candidate)}
          >
            <span className="text-sm font-medium text-foreground">
              {connectionMethodAcceptsCustomerOAuthClient(candidate)
                ? `Use your own ${appName} OAuth app`
                : candidate.label ?? `Use a ${appName} API key`}
            </span>
            {candidate.whenToUse ? (
              <span className="text-xs font-normal text-muted-foreground">{candidate.whenToUse}</span>
            ) : null}
          </Button>
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}
