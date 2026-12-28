import type { PluginWorkspaceParams, PluginWorkspacePrepareParams, PluginWorkspacePrepareResult, PluginWorkspaceResult } from "./workspace-provider.js";
import type { PluginEnvironmentTaskParams, PluginEnvironmentTaskResult } from "./environment-tasks.js";
import type { AgentLifecycleRequest, AgentLifecycleResult } from "@paperclipai/shared";
import type {
  AiConnectionRouterRequest,
  AiConnectionRouterResult,
  AiProviderCatalogResult,
  AiProviderFastResponseRequest,
  AiProviderFastResponseResult,
  AiProviderRevokeRequest,
  AiProviderRuntimeRequest,
  AiProviderRuntimeResult,
} from "@paperclipai/shared";
import type {
  OAuthBrokerStatusParams,
  OAuthBrokerStatusResult,
  OAuthBrokerStartAuthorizationParams,
  OAuthBrokerStartAuthorizationResult,
  OAuthBrokerStartMcpOAuthRelaySessionParams,
  OAuthBrokerStartMcpOAuthRelaySessionResult,
  OAuthBrokerClaimCredentialsParams,
  OAuthBrokerClaimCredentialsResult,
  OAuthBrokerRefreshCredentialsParams,
  OAuthBrokerCredentialsPayload,
  OAuthBrokerRevokeTokenParams,
  OAuthBrokerRevokeTokenResult,
} from "./oauth-broker.js";
import type {
  McpBrokerIdentityParams,
  McpBrokerIdentityResult,
  McpBrokerSyncClientMirrorParams,
  McpBrokerSyncClientMirrorResult,
  McpBrokerSyncRevocationIndexParams,
  McpBrokerSyncRevocationIndexResult,
  McpBrokerVerifySubscriptionAuthorityParams,
  McpBrokerVerifySubscriptionAuthorityResult,
} from "./mcp-broker.js";
import type {
  TrialInferenceGetStatusParams,
  TrialInferenceStatusResult,
  TrialInferenceResolveCredentialsParams,
  TrialInferenceCredentialsResult,
  TrialInferenceMarkExhaustedParams,
  TrialInferenceOnAgentsMigratedParams,
  TrialInferenceAckResult,
} from "./trial-inference.js";
import type {
  InspectionAuthorizeReadParams,
  InspectionAuthorizeReadResult,
  InspectionAuthorizeLivenessParams,
  InspectionAuthorizeLivenessResult,
  InspectionFormatResponseParams,
  InspectionFormatResponseResult,
} from "./inspection-authority.js";
import type { GitHubReviewExtensionRequest, GitHubReviewExtensionResult } from "@paperclipai/shared";
/**
 * `definePlugin` — the top-level helper for authoring a Paperclip plugin.
 *
 * Plugin authors call `definePlugin()` and export the result as the default
 * export from their worker entrypoint. The host imports the worker module,
 * calls `setup()` with a `PluginContext`, and from that point the plugin
 * responds to events, jobs, webhooks, and UI requests through the context.
 *
 * @see PLUGIN_SPEC.md §14.1 — Example SDK Shape
 *
 * @example
 * ```ts
 * // dist/worker.ts
 * import { definePlugin } from "@paperclipai/plugin-sdk";
 *
 * export default definePlugin({
 *   async setup(ctx) {
 *     ctx.logger.info("Linear sync plugin starting");
 *
 *     // Subscribe to events
 *     ctx.events.on("issue.created", async (event) => {
 *       const companyId = event.companyId;
 *       const config = await ctx.config.get(companyId);
 *       const apiKey = await ctx.secrets.resolve(config.apiKeyRef, { companyId, configPath: "apiKeyRef" });
 *       await ctx.http.fetch(`https://api.linear.app/...`, {
 *         method: "POST",
 *         headers: { Authorization: `Bearer ${apiKey}` },
 *         body: JSON.stringify({ title: event.payload.title }),
 *       });
 *     });
 *
 *     // Register a job handler
 *     ctx.jobs.register("full-sync", async (job) => {
 *       ctx.logger.info("Running full-sync job", { runId: job.runId });
 *       // ... sync logic
 *     });
 *
 *     // Register data for the UI
 *     ctx.data.register("sync-health", async ({ companyId }) => {
 *       const state = await ctx.state.get({
 *         scopeKind: "company",
 *         scopeId: String(companyId),
 *         stateKey: "last-sync",
 *       });
 *       return { lastSync: state };
 *     });
 *   },
 * });
 * ```
 */

import type {
  PluginContext,
  ResourceLifecycleEvent,
  ResourceLifecycleResult,
  TelemetryPluginEvent,
} from "./types.js";
import type {
  PluginEnvironmentAcquireLeaseParams,
  PluginEnvironmentDestroyLeaseParams,
  PluginEnvironmentInspectLeaseParams,
  PluginEnvironmentLeaseObservation,
  PluginEnvironmentExecuteParams,
  PluginEnvironmentExecuteResult,
  PluginEnvironmentRunnerIngressEndpointParams,
  PluginEnvironmentRunnerIngressEndpoint,
  PluginEnvironmentSyncInParams,
  PluginEnvironmentSyncOutParams,
  PluginEnvironmentSyncResult,
  PluginEnvironmentStartInteractiveSetupParams,
  PluginEnvironmentInteractiveSetupSession,
  PluginEnvironmentGetInteractiveSetupParams,
  PluginEnvironmentCaptureTemplateParams,
  PluginEnvironmentCaptureTemplateResult,
  PluginEnvironmentCancelInteractiveSetupParams,
  PluginEnvironmentCancelInteractiveSetupResult,
  PluginEnvironmentDeleteTemplateParams,
  PluginEnvironmentDeleteTemplateResult,
  PluginEnvironmentLease,
  PluginEnvironmentProbeParams,
  PluginEnvironmentProbeResult,
  PluginEnvironmentRealizeWorkspaceParams,
  PluginEnvironmentRealizeWorkspaceResult,
  PluginEnvironmentReleaseLeaseParams,
  PluginEnvironmentTerminationReceipt,
  PluginEnvironmentResumeLeaseParams,
  PluginEnvironmentValidateConfigParams,
  PluginEnvironmentValidationResult,
  DetectExternalObjectsParams,
  DetectExternalObjectsResult,
  ResolveExternalObjectParams,
  PluginExternalObjectResolveResult,
  RefreshExternalObjectsParams,
  RefreshExternalObjectsResult,
  PluginLoginPtyOpenParams,
  PluginLoginPtyOpenResult,
  PluginLoginPtyInputParams,
  PluginLoginPtyReadCredentialParams,
  PluginLoginPtyReadCredentialResult,
  PluginLoginPtyStopParams,
  PluginLoginPtyCloseParams,
  PluginLoginPtyCloseResult,
  PluginDuplexChannelOpenParams,
  PluginDuplexChannelOpenResult,
  PluginDuplexChannelWriteParams,
  PluginDuplexChannelStopParams,
  PluginDuplexChannelCloseParams,
  PluginDuplexChannelCloseResult,
  PluginWebhookBrokerSetBindingParams,
  PluginWebhookBrokerLeaseEventsParams,
  PluginWebhookBrokerLeaseEventsResult,
  PluginWebhookBrokerAckEventsParams,
  PluginWebhookBrokerAckEventsResult,
  PluginChannelBrokerOperationParams,
  PluginAvailabilityNotice,
  PluginAvailabilityNotifyResult,
} from "./protocol.js";

// ---------------------------------------------------------------------------
// Health check result
// ---------------------------------------------------------------------------

/**
 * Optional plugin-reported diagnostics returned from the `health()` RPC method.
 *
 * @see PLUGIN_SPEC.md §13.2 — `health`
 */
export interface PluginHealthDiagnostics {
  /** Machine-readable status: `"ok"` | `"degraded"` | `"error"`. */
  status: "ok" | "degraded" | "error";
  /** Human-readable description of the current health state. */
  message?: string;
  /** Plugin-reported key-value diagnostics (e.g. connection status, queue depth). */
  details?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Config validation result
// ---------------------------------------------------------------------------

/**
 * Result returned from the `validateConfig()` RPC method.
 *
 * @see PLUGIN_SPEC.md §13.3 — `validateConfig`
 */
export interface PluginConfigValidationResult {
  /** Whether the config is valid. */
  ok: boolean;
  /** Non-fatal warnings about the config. */
  warnings?: string[];
  /** Validation errors (populated when `ok` is `false`). */
  errors?: string[];
}

// ---------------------------------------------------------------------------
// Webhook handler input
// ---------------------------------------------------------------------------

/**
 * Input received by the plugin worker's `handleWebhook` handler.
 *
 * @see PLUGIN_SPEC.md §13.7 — `handleWebhook`
 */
export interface PluginWebhookInput {
  /** Endpoint key matching the manifest declaration. */
  endpointKey: string;
  /** Inbound request headers. */
  headers: Record<string, string | string[]>;
  /** Raw request body as a UTF-8 string. */
  rawBody: string;
  /** Parsed JSON body (if applicable and parseable). */
  parsedBody?: unknown;
  /** Unique request identifier for idempotency checks. */
  requestId: string;
}

export interface PluginApiRequestInput {
  routeKey: string;
  method: string;
  path: string;
  params: Record<string, string>;
  query: Record<string, string | string[]>;
  body: unknown;
  actor: {
    actorType: "user" | "agent";
    actorId: string;
    agentId?: string | null;
    userId?: string | null;
    runId?: string | null;
  };
  companyId: string;
  headers: Record<string, string>;
}

export interface PluginApiResponse {
  /** Server-only upstream for a declared WebSocket route. Never returned as JSON. */
  websocket?: { url: string; headers?: Record<string, string> };
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
}

// ---------------------------------------------------------------------------
// Config change context
// ---------------------------------------------------------------------------

/**
 * Scope metadata delivered alongside a `configChanged` RPC so the worker knows
 * *which company's* configuration changed.
 *
 * The host→worker `configChanged` message has always carried the company scope,
 * but the SDK historically dropped it before invoking `onConfigChanged`, leaving
 * proactive plugins to keep a single worker-global config. That is safe for a
 * single-tenant plugin but silently collapses a multi-company plugin onto
 * whichever company's config was delivered last. Threading the scope through
 * lets a `multiCompanyConfig` plugin maintain per-company state.
 *
 * @see PLUGIN_SPEC.md §13.4 — `configChanged`
 */
export interface PluginConfigChangeContext {
  /**
   * The company whose configuration changed, or `null` for an instance/global
   * save that is not bound to a specific company.
   */
  companyId: string | null;
}

// ---------------------------------------------------------------------------
// Plugin definition
// ---------------------------------------------------------------------------

/**
 * The plugin definition shape passed to `definePlugin()`.
 *
 * The only required field is `setup`, which receives the `PluginContext` and
 * is where the plugin registers its handlers (events, jobs, data, actions,
 * tools, etc.).
 *
 * All other lifecycle hooks are optional. If a hook is not implemented the
 * host applies default behaviour (e.g. restarting the worker on config change
 * instead of calling `onConfigChanged`).
 *
 * @see PLUGIN_SPEC.md §13 — Host-Worker Protocol
 */
export interface PluginDefinition {
  /**
   * Called once when the plugin worker starts up, after `initialize` completes.
   *
   * This is where the plugin registers all its handlers: event subscriptions,
   * job handlers, data/action handlers, and tool registrations. Registration
   * must be synchronous after `setup` resolves — do not register handlers
   * inside async callbacks that may resolve after `setup` returns.
   *
   * @param ctx - The full plugin context provided by the host
   */
  setup(ctx: PluginContext): Promise<void>;

  /**
   * Called when the host wants to know if the plugin is healthy.
   *
   * The host polls this on a regular interval and surfaces the result in the
   * plugin health dashboard. If not implemented, the host infers health from
   * worker process liveness.
   *
   * @see PLUGIN_SPEC.md §13.2 — `health`
   */
  onHealth?(): Promise<PluginHealthDiagnostics>;

  /**
   * When true, this plugin's worker correctly serves configuration from more
   * than one company inside a single worker process — for example by keying its
   * state on `context.companyId` in `onConfigChanged` and running one connection
   * / subscription set per company.
   *
   * When false or omitted (the default), the plugin is treated as single-tenant.
   * The host then **fails closed** if `configChanged` would ever deliver a
   * second, distinct company's configuration to the same worker: instead of
   * silently collapsing the worker onto whichever company arrived last (a
   * cross-tenant identity/secret confusion bug), the delivery is rejected with
   * `PLUGIN_RPC_ERROR_CODES.CROSS_TENANT_CONFIG`. Re-delivering an unchanged
   * config for a different company (idempotent replay) is still allowed.
   */
  multiCompanyConfig?: boolean;

  /**
   * Called when the operator updates this plugin's company-scoped configuration
   * at runtime, without restarting the worker.
   *
   * If not implemented, the host restarts the worker to apply the new config.
   *
   * @param newConfig - The newly resolved configuration
   * @param context - Scope of the change. `context.companyId` identifies the
   *   company whose config changed (null for an instance/global save). A
   *   multi-company plugin (`multiCompanyConfig: true`) MUST key its per-company
   *   state on this value rather than assuming a single global config.
   * @see PLUGIN_SPEC.md §13.4 — `configChanged`
   */
  onConfigChanged?(
    newConfig: Record<string, unknown>,
    context?: PluginConfigChangeContext,
  ): Promise<void>;

  /**
   * Called when the host is about to shut down the plugin worker.
   *
   * The worker has at most 10 seconds (configurable via plugin config) to
   * finish in-flight work and resolve this promise. After the deadline the
   * host sends SIGTERM, then SIGKILL.
   *
   * @see PLUGIN_SPEC.md §12.5 — Graceful Shutdown Policy
   */
  onShutdown?(): Promise<void>;

  /** Prove plugin-owned background work is quiescent for idle sleep.
   * The SDK first closes admission and checks accepted RPCs and notifications.
   * Return `none` only when timers, sockets, detached operations and cleanup
   * are settled and cannot start work until signal aborts. Do not cancel useful
   * work to satisfy this check. Missing hooks, failures and uncertainty block
   * sleep. The signal aborts on exact-owner release or bounded hold expiry.
   * Plugins with autonomous work must keep returning `present` unless they
   * can safely suspend and resume that work under this contract.
   */
  onIdleDrain?(signal: AbortSignal): Promise<"none" | "present" | "unknown">;

  /**
   * Called to validate the current plugin configuration.
   *
   * The host calls this:
   * - after the plugin starts (to surface config errors immediately)
   * - after the operator saves a new config (to validate before persisting)
   * - via the "Test Connection" button in the settings UI
   *
   * @param config - The configuration to validate
   * @see PLUGIN_SPEC.md §13.3 — `validateConfig`
   */
  onValidateConfig?(config: Record<string, unknown>): Promise<PluginConfigValidationResult>;

  /**
   * Called to handle an inbound webhook delivery.
   *
   * The host routes `POST /api/plugins/:pluginId/webhooks/:endpointKey` to
   * this handler. The plugin is responsible for signature verification using
   * a resolved secret ref.
   *
   * If not implemented but webhooks are declared in the manifest, the host
   * returns HTTP 501 for webhook deliveries.
   *
   * @param input - Webhook delivery metadata and payload
   * @see PLUGIN_SPEC.md §13.7 — `handleWebhook`
   */
  onWebhook?(input: PluginWebhookInput): Promise<void>;

  /**
   * Called for manifest-declared scoped JSON API routes under
   * `/api/plugins/:pluginId/api/*` after the host has enforced auth, company
   * access, capabilities, and checkout policy.
   */
  onApiRequest?(input: PluginApiRequestInput): Promise<PluginApiResponse>;

  /**
   * Called when Paperclip scans issue/comment/document content and asks this
   * plugin whether any sanitized URL candidates belong to its external object
   * providers. The host has already stripped URL userinfo, query strings, and
   * fragments unless provider-safe identity components were explicitly hashed.
   *
   * Requires `external.objects.detect`.
   */
  onDetectExternalObjects?(
    params: DetectExternalObjectsParams,
  ): Promise<DetectExternalObjectsResult>;

  /**
   * Complete required work for the committed agent lifecycle phase.
   * Requires manifest `agentLifecycle: true` and `agents.lifecycle.manage`.
   * Echo operationId/version; return pending until the effect finishes.
   * Calls can repeat. Fence older versions and make external effects idempotent.
   */
  onAgentLifecycle?(params: AgentLifecycleRequest): Promise<AgentLifecycleResult>;

  /**
   * Reconcile a committed resource event. Requires manifest resourceLifecycle and events.subscribe.
   * The host acknowledges successful results and replays interrupted/unfinished work.
   * Calls are at least once, in order per resource. Re-read current state and use
   * idempotent external operations; deletion events remain available after the row is gone.
   */
  onResourceLifecycle?(event: ResourceLifecycleEvent): Promise<ResourceLifecycleResult>;

  /** Propose a member from host-authorized candidates. Requires ai.connections.route. */
  onRouteAiConnection?(params: AiConnectionRouterRequest): Promise<AiConnectionRouterResult>;

  /** Return current availability and model catalog for this AI provider. Requires ai.providers.provide. */
  onGetAiProviderCatalog?(): Promise<AiProviderCatalogResult>;

  /** Mint short-lived runtime credentials/endpoint for one authorized execution or setup probe. Requires ai.providers.provide. */
  onPrepareAiProviderRuntime?(params: AiProviderRuntimeRequest): Promise<AiProviderRuntimeResult>;

  /** Best-effort revoke one active lease or all leases for a connection/grant/agent. Requires ai.providers.provide. */
  onRevokeAiProviderRuntime?(params: AiProviderRevokeRequest): Promise<void>;

  /** Optional: resolve short-lived runtime credentials/endpoint for fast-response acknowledgements. Requires ai.providers.provide. */
  onResolveFastResponseRuntime?(params: AiProviderFastResponseRequest): Promise<AiProviderFastResponseResult | null>;

  /** Receive sanitized server-side telemetry events emitted by the host. Requires telemetry.events.subscribe. */
  onTelemetryEvent?(event: TelemetryPluginEvent): Promise<void>;

  /**
   * Return current OAuth broker availability, advertised profiles, and optional
   * MCP OAuth relay endpoints. Requires `oauth.broker.provide`.
   */
  onGetOAuthBrokerStatus?(params: OAuthBrokerStatusParams): Promise<OAuthBrokerStatusResult>;

  /**
   * Start a brokered OAuth authorization session and return the provider or
   * confirmation URL. Requires `oauth.broker.provide`.
   *
   * Security: never log `returnState` or any returned handoff session token.
   */
  onStartBrokerAuthorization?(
    params: OAuthBrokerStartAuthorizationParams,
  ): Promise<OAuthBrokerStartAuthorizationResult>;

  /**
   * Start a brokered MCP OAuth callback relay session. Requires `oauth.broker.provide`.
   *
   * Security: never log `returnState` or the minted relay `state`.
   */
  onStartMcpOAuthRelaySession?(
    params: OAuthBrokerStartMcpOAuthRelaySessionParams,
  ): Promise<OAuthBrokerStartMcpOAuthRelaySessionResult>;

  /**
   * Redeem an authorization claim for normalized OAuth credentials or an MCP
   * OAuth relay callback payload. Requires `oauth.broker.provide`.
   *
   * Idempotency: bind retries to `redemptionId` so transient failures can retry safely.
   * Security: never log parameters or returned tokens/authorization codes.
   */
  onClaimBrokerCredentials?(
    params: OAuthBrokerClaimCredentialsParams,
  ): Promise<OAuthBrokerClaimCredentialsResult>;

  /**
   * Refresh an OAuth grant via the broker and return normalized credentials.
   * Requires `oauth.broker.provide`.
   *
   * Security: never log `refreshToken` or returned credentials.
   */
  onRefreshBrokerCredentials?(
    params: OAuthBrokerRefreshCredentialsParams,
  ): Promise<OAuthBrokerCredentialsPayload>;

  /**
   * Revoke an upstream OAuth token through the broker. Requires `oauth.broker.provide`.
   *
   * Idempotency: revocations should be safe to retry on transient failures.
   * Security: never log `token`.
   */
  onRevokeBrokerToken?(
    params: OAuthBrokerRevokeTokenParams,
  ): Promise<OAuthBrokerRevokeTokenResult>;

  /**
   * Deliver a plugin availability notification to a subscribed recipient.
   * Requires `plugin.availability.notify`. Return `{ accepted: true }` once
   * delivery is accepted; return `{ accepted: false }` or throw to retry later.
   *
   * Delivery is at-least-once: the host may retry the same notice after an RPC
   * timeout or worker crash even if the plugin already sent the email.
   * `notice.issueId` is a stable delivery key for the subscription, so plugin
   * authors MUST use `notice.issueId` as the downstream provider's idempotency
   * key to prevent duplicate emails.
   */
  onPluginAvailabilityNotice?(
    notice: PluginAvailabilityNotice,
  ): Promise<PluginAvailabilityNotifyResult>;

  onExtendGitHubReview?(params: GitHubReviewExtensionRequest): Promise<GitHubReviewExtensionResult>;

  /**
   * Called when Paperclip needs the current normalized status for one external
   * object owned by a manifest-declared provider.
   *
   * Requires `external.objects.read`.
   */
  onResolveExternalObject?(
    params: ResolveExternalObjectParams,
  ): Promise<PluginExternalObjectResolveResult>;

  /**
   * Optional batch resolver used by providers that can refresh many objects
   * more efficiently than individual `onResolveExternalObject` calls.
   *
   * Requires `external.objects.refresh`.
   */
  onRefreshExternalObjects?(
    params: RefreshExternalObjectsParams,
  ): Promise<RefreshExternalObjectsResult>;

  /**
   * Called to validate provider-specific configuration for a plugin-hosted
   * environment driver.
   */
  onEnvironmentValidateConfig?(
    params: PluginEnvironmentValidateConfigParams,
  ): Promise<PluginEnvironmentValidationResult>;

  /** Required with manifest.workspaceProvider, together with project resource lifecycle. */
  onWorkspacePrepare?(params: PluginWorkspacePrepareParams): Promise<PluginWorkspacePrepareResult>;
  onWorkspaceOperation?(params: PluginWorkspaceParams): Promise<PluginWorkspaceResult>;

  /** Provide Runner execution: prepare resources, start Runner, connect via PRP, and manage task lifecycle. */
  onEnvironmentTask?(params: PluginEnvironmentTaskParams): Promise<PluginEnvironmentTaskResult>;

  /** Called to test reachability or readiness of a plugin-hosted environment. */
  onEnvironmentProbe?(
    params: PluginEnvironmentProbeParams,
  ): Promise<PluginEnvironmentProbeResult>;

  /** Called before a run starts to acquire a provider lease. */
  onEnvironmentAcquireLease?(
    params: PluginEnvironmentAcquireLeaseParams,
  ): Promise<PluginEnvironmentLease>;

  /** Called to reconnect to a previously acquired provider lease. */
  onEnvironmentResumeLease?(
    params: PluginEnvironmentResumeLeaseParams,
  ): Promise<PluginEnvironmentLease>;

  /** Called when a run finishes and the provider lease can be released. */
  onEnvironmentReleaseLease?(
    params: PluginEnvironmentReleaseLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt | void>;

  /** Stop this exact allocation and retain all files, regardless of release
   * policy. Throw if stop cannot be confirmed; never destroy as a fallback.
   * Separate worker discovery lets the host safely defer older providers. */
  onEnvironmentStopLease?(
    params: PluginEnvironmentReleaseLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt>;

  /** Called when the host needs to force-destroy provider state. */
  onEnvironmentDestroyLease?(
    params: PluginEnvironmentDestroyLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt | void>;

  /** Read provider state only. This must not start or reconnect a sandbox. */
  onEnvironmentInspectLease?(
    params: PluginEnvironmentInspectLeaseParams,
  ): Promise<PluginEnvironmentLeaseObservation>;

  /** Called to materialize the run workspace inside the provider lease. */
  onEnvironmentRealizeWorkspace?(
    params: PluginEnvironmentRealizeWorkspaceParams,
  ): Promise<PluginEnvironmentRealizeWorkspaceResult>;

  /** Called to execute a command inside the provider lease. */
  onEnvironmentExecute?(
    params: PluginEnvironmentExecuteParams,
  ): Promise<PluginEnvironmentExecuteResult>;

  /** Return an authenticated private WebSocket ingress for runnerd. */
  onEnvironmentRunnerIngressEndpoint?(
    params: PluginEnvironmentRunnerIngressEndpointParams,
  ): Promise<PluginEnvironmentRunnerIngressEndpoint>;

  /**
   * Optional, opt-in: called before execution to place host files/directories at
   * target sandbox paths using a provider-native transport instead of the default
   * base64-over-exec fallback. Defining this hook (together with
   * `onEnvironmentSyncOut`) advertises `environmentSyncIn`; leaving it undefined
   * keeps the byte-identical fallback. See `doc/plugins/SANDBOX_FILE_SYNC_HOOKS.md`.
   */
  onEnvironmentSyncIn?(
    params: PluginEnvironmentSyncInParams,
  ): Promise<PluginEnvironmentSyncResult>;

  /**
   * Optional, opt-in: called after execution to copy sandbox files/directories
   * back to target host paths using a provider-native transport. Defining this
   * hook (together with `onEnvironmentSyncIn`) advertises `environmentSyncOut`.
   * See `doc/plugins/SANDBOX_FILE_SYNC_HOOKS.md`.
   */
  onEnvironmentSyncOut?(
    params: PluginEnvironmentSyncOutParams,
  ): Promise<PluginEnvironmentSyncResult>;

  /** Called to start an interactive setup sandbox and return redacted connection metadata. */
  onEnvironmentStartInteractiveSetup?(
    params: PluginEnvironmentStartInteractiveSetupParams,
  ): Promise<PluginEnvironmentInteractiveSetupSession>;

  /** Called to read setup status and, when authorized, a one-time connection payload. */
  onEnvironmentGetInteractiveSetup?(
    params: PluginEnvironmentGetInteractiveSetupParams,
  ): Promise<PluginEnvironmentInteractiveSetupSession>;

  /** Called to capture a reusable provider template from a live setup sandbox. */
  onEnvironmentCaptureTemplate?(
    params: PluginEnvironmentCaptureTemplateParams,
  ): Promise<PluginEnvironmentCaptureTemplateResult>;

  /** Called to cancel and clean up a setup sandbox without promoting a template. */
  onEnvironmentCancelInteractiveSetup?(
    params: PluginEnvironmentCancelInteractiveSetupParams,
  ): Promise<PluginEnvironmentCancelInteractiveSetupResult>;

  /** Called for optional best-effort cleanup of a captured provider template. */
  onEnvironmentDeleteTemplate?(
    params: PluginEnvironmentDeleteTemplateParams,
  ): Promise<PluginEnvironmentDeleteTemplateResult>;

  /**
   * Called to open one live Claude `setup-token` login pseudo-terminal.
   * The worker registers the terminal under the host route identifier and returns a
   * worker session identifier for the output notification binding only. The worker
   * streams output and the exit through `ctx.loginPty`, never as a reply.
   * Defining the four `onLoginPty*` hooks advertises the four methods.
   */
  onLoginPtyOpen?(
    params: PluginLoginPtyOpenParams,
  ): Promise<PluginLoginPtyOpenResult>;

  /** Called to write delayed input to an open login pseudo-terminal, keyed by the worker session identifier. */
  onLoginPtyInput?(params: PluginLoginPtyInputParams): Promise<void>;

  /** Optional fixed credential read, advertised through supported-method discovery. */
  onLoginPtyReadCredential?(params: PluginLoginPtyReadCredentialParams): Promise<PluginLoginPtyReadCredentialResult>;

  /** Called to stop an open login pseudo-terminal child, keyed by the worker session identifier. */
  onLoginPtyStop?(params: PluginLoginPtyStopParams): Promise<void>;

  /**
   * Called to close an open login pseudo-terminal by the host route identifier. The
   * worker closes the exact terminal registered under that identifier and returns a
   * close acknowledgement that carries the same identifier.
   */
  onLoginPtyClose?(
    params: PluginLoginPtyCloseParams,
  ): Promise<PluginLoginPtyCloseResult>;

  /**
   * Called to open one persistent duplex channel. The worker registers the
   * channel under the host route identifier and returns a worker session
   * identifier for the data notification binding only. The worker streams data
   * and the exit through worker→host notifications, never as a reply. Defining
   * the four `onDuplexChannel*` hooks advertises the four methods. The host reads
   * the open verb to gate the `duplexCommandStream` capability.
   *
   * HTTP/2 is the preferred transport. `queue_v1` is the soft-deprecated fallback.
   */
  onDuplexChannelOpen?(
    params: PluginDuplexChannelOpenParams,
  ): Promise<PluginDuplexChannelOpenResult>;

  /** Called to write raw input to an open duplex channel, keyed by the worker session identifier. */
  onDuplexChannelWrite?(params: PluginDuplexChannelWriteParams): Promise<void>;

  /** Called to stop an open duplex channel child, keyed by the worker session identifier. */
  onDuplexChannelStop?(params: PluginDuplexChannelStopParams): Promise<void>;

  /**
   * Called to close an open duplex channel by the host route identifier. The
   * worker closes the exact channel registered under that identifier and returns
   * a close acknowledgement that carries the same identifier.
   */
  onDuplexChannelClose?(
    params: PluginDuplexChannelCloseParams,
  ): Promise<PluginDuplexChannelCloseResult>;

  /**
   * Register or deactivate a webhook binding through a `webhooks.broker.provide`
   * plugin. The plugin acts strictly as an untrusted transport/crypto broker:
   * Core always performs canonical provider byte/signature verification, DB
   * delivery idempotency, and DB-only idle-wake checks.
   */
  onSetWebhookBinding?(
    params: PluginWebhookBrokerSetBindingParams,
  ): Promise<void>;

  /**
   * Lease a batch of pending webhook events through an operator-managed
   * `webhooks.broker.provide` plugin. Core treats every leased event as
   * untrusted input and independently verifies provider signatures, bindings,
   * and DB delivery idempotency.
   */
  onLeaseBrokerEvents?(
    params: PluginWebhookBrokerLeaseEventsParams,
  ): Promise<PluginWebhookBrokerLeaseEventsResult | null>;

  /**
   * Acknowledge processed delivery IDs for a leased webhook batch (optionally
   * returning signed form receipts). Requires `webhooks.broker.provide`.
   */
  onAcknowledgeBrokerEvents?(
    params: PluginWebhookBrokerAckEventsParams,
  ): Promise<PluginWebhookBrokerAckEventsResult>;

  /**
   * Execute a generic opaque channel broker transport operation for
   * `"slack-events" | "slack-forms" | "github-app" | "photon-receiver"`.
   * The plugin is an untrusted transport/crypto broker; Core validates all
   * returned receipts, signatures, and identity bindings against local state.
   */
  onRunChannelBrokerOperation?(
    params: PluginChannelBrokerOperationParams,
  ): Promise<unknown>;

  /**
   * Return current MCP broker instance identity and non-secret credential
   * generation. Requires `mcp.broker.provide` and operator trust.
   */
  onGetMcpBrokerIdentity?(
    params: McpBrokerIdentityParams,
  ): Promise<McpBrokerIdentityResult>;

  /**
   * Publish an MCP client mirror page through an operator-trusted
   * `mcp.broker.provide` plugin. Security: never log `serialized` (may contain `deviceKey`).
   */
  onSyncMcpClientMirror?(
    params: McpBrokerSyncClientMirrorParams,
  ): Promise<McpBrokerSyncClientMirrorResult>;

  /**
   * Publish an MCP revocation index page through an operator-trusted
   * `mcp.broker.provide` plugin. Security: never log `serialized` (may contain HMAC `key`).
   */
  onSyncMcpRevocationIndex?(
    params: McpBrokerSyncRevocationIndexParams,
  ): Promise<McpBrokerSyncRevocationIndexResult>;

  /**
   * Verify a hosted MCP subscription authority proof through an operator-trusted
   * `mcp.broker.provide` plugin. Security: never log `serialized` (contains bearer proof).
   */
  onVerifyMcpSubscriptionAuthority?(
    params: McpBrokerVerifySubscriptionAuthorityParams,
  ): Promise<McpBrokerVerifySubscriptionAuthorityResult>;

  /**
   * Read managed starter-trial inference status for a company through an
   * operator-trusted `ai.trial.provide` plugin.
   */
  onGetTrialInferenceStatus?(
    params: TrialInferenceGetStatusParams,
  ): Promise<TrialInferenceStatusResult | null>;

  /**
   * Resolve short-lived upstream credentials for starter-trial inference
   * through an operator-trusted `ai.trial.provide` plugin.
   * Security: never log `apiKey`.
   */
  onResolveTrialInferenceCredentials?(
    params: TrialInferenceResolveCredentialsParams,
  ): Promise<TrialInferenceCredentialsResult | null>;

  /**
   * Handle exhaustion reporting for a company's starter-trial inference through
   * an operator-trusted `ai.trial.provide` plugin.
   */
  onMarkTrialInferenceExhausted?(
    params: TrialInferenceMarkExhaustedParams,
  ): Promise<TrialInferenceAckResult>;

  /**
   * Handle notification that trial agents have been migrated onto user-owned
   * AI connections through an operator-trusted `ai.trial.provide` plugin.
   */
  onNotifyTrialAgentsMigrated?(
    params: TrialInferenceOnAgentsMigratedParams,
  ): Promise<TrialInferenceAckResult>;

  /**
   * Authorize an incoming read-only operator inspection request through an
   * operator-trusted `inspection.authority.provide` plugin.
   * Security: never log `headers` (may carry single-use permit tokens).
   */
  onAuthorizeInspectionRead?(
    params: InspectionAuthorizeReadParams,
  ): Promise<InspectionAuthorizeReadResult>;

  /**
   * Authorize an incoming run-liveness query through an operator-trusted
   * `inspection.authority.provide` plugin.
   * Security: never log `headers` (may carry signed liveness tokens).
   */
  onAuthorizeInspectionLiveness?(
    params: InspectionAuthorizeLivenessParams,
  ): Promise<InspectionAuthorizeLivenessResult>;

  /**
   * Optionally format an already-redacted, size-bounded read-only inspection
   * result through an operator-trusted `inspection.authority.provide` plugin.
   * Return `null` to keep Core's default JSON response.
   */
  onFormatInspectionResponse?(
    params: InspectionFormatResponseParams,
  ): Promise<InspectionFormatResponseResult | null>;
  /**
   * Evaluate a team management or access-grant policy hook via a `teams.policy.provide` plugin.
   */
  onEvaluateTeamPolicy?(
    params: Record<string, unknown>,
  ): Promise<{ allowed?: boolean; reason?: string; code?: string } | null>;
}

// ---------------------------------------------------------------------------
// PaperclipPlugin — the sealed object returned by definePlugin()
// ---------------------------------------------------------------------------

/**
 * The sealed plugin object returned by `definePlugin()`.
 *
 * Plugin authors export this as the default export from their worker
 * entrypoint. The host imports it and calls the lifecycle methods.
 *
 * @see PLUGIN_SPEC.md §14 — SDK Surface
 */
export interface PaperclipPlugin {
  /** The original plugin definition passed to `definePlugin()`. */
  readonly definition: PluginDefinition;
}

// ---------------------------------------------------------------------------
// definePlugin — top-level factory
// ---------------------------------------------------------------------------

/**
 * Define a Paperclip plugin.
 *
 * Call this function in your worker entrypoint and export the result as the
 * default export. The host will import the module and call lifecycle methods
 * on the returned object.
 *
 * @param definition - Plugin lifecycle handlers
 * @returns A sealed `PaperclipPlugin` object for the host to consume
 *
 * @example
 * ```ts
 * import { definePlugin } from "@paperclipai/plugin-sdk";
 *
 * export default definePlugin({
 *   async setup(ctx) {
 *     ctx.logger.info("Plugin started");
 *     ctx.events.on("issue.created", async (event) => {
 *       // handle event
 *     });
 *   },
 *
 *   async onHealth() {
 *     return { status: "ok" };
 *   },
 * });
 * ```
 *
 * @see PLUGIN_SPEC.md §14.1 — Example SDK Shape
 */
export function definePlugin(definition: PluginDefinition): PaperclipPlugin {
  return Object.freeze({ definition });
}
