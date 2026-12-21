import { and, asc, eq, inArray } from "drizzle-orm";
import { pluginCompanySettings, pluginConfig, plugins, type Db } from "@paperclipai/db";
import type {
  GitHubAppCloudState,
  PaperclipPluginManifestV1,
  WebhookBrokerChannel,
} from "@paperclipai/shared";
import {
  JsonRpcCallError,
  PLUGIN_RPC_ERROR_CODES,
  type HostToWorkerMethodName,
  type HostToWorkerMethods,
  type PluginWebhookBrokerEvent,
  type PluginWebhookBrokerLeaseEventsResult,
} from "@paperclipai/plugin-sdk";
import { logger } from "../middleware/logger.js";
import { redactSensitiveText } from "../redaction.js";
import { cloudStackAuthConfigFromEnv, type CloudStackEnvironment } from "./cloud-stack-jws.js";
import { SECRET_LIKE_CONFIG_KEY_PATTERN } from "./managed-config.js";
import {
  hasManagedPluginEnabledCompaniesScope,
  isManagedAutoInstalledPlugin,
  managedPluginEnabledCompanies,
} from "./managed-plugin-worker-env.js";
import {
  PaperclipCloudConnectorError,
  type SealedConnectorEvents,
} from "./paperclip-cloud-connector.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { getRegisteredPluginWorkerManager } from "./plugin-worker-registry.js";
import { PluginWorkerUnavailableError } from "./plugin-worker-unavailable-error.js";

export const WEBHOOK_BROKER_DEFAULT_TIMEOUT_MS = 15_000;
export const WEBHOOK_BROKER_MIN_TIMEOUT_MS = 100;
export const WEBHOOK_BROKER_MAX_TIMEOUT_MS = 30_000;

export type WebhookBrokerMethodName =
  | "setWebhookBinding"
  | "leaseBrokerEvents"
  | "acknowledgeBrokerEvents"
  | "runChannelBrokerOperation";

export type WebhookBrokerIdentity = Readonly<{
  instanceId: string;
  environment: CloudStackEnvironment;
}>;

export interface AuthorizedWebhookBrokerPlugin {
  pluginId: string;
  pluginKey: string;
  manifest: PaperclipPluginManifestV1;
  workerManager: PluginWorkerManager;
  processToken: symbol | null;
  managed: boolean;
}

export interface ResolveWebhookBrokerOptions {
  /** Company UUID for company-scoped operations; omit or pass `null` for instance-wide leasing. */
  companyId?: string | null;
  /** Optional channel filter for `runChannelBrokerOperation`. */
  channel?: WebhookBrokerChannel;
  /** Optional required worker RPC method checked against `supportedMethods` when advertised. */
  method?: WebhookBrokerMethodName;
  /** Explicit worker manager override; defaults to the process manager registered on `db`. */
  workerManager?: PluginWorkerManager | null;
  /** Optional environment override (used for `PAPERCLIP_MANAGED_CONFIG` and fallback identity). */
  env?: NodeJS.ProcessEnv;
  /** Optional RPC timeout override (clamped to `[WEBHOOK_BROKER_MIN_TIMEOUT_MS, WEBHOOK_BROKER_MAX_TIMEOUT_MS]`). */
  timeoutMs?: number;
}

export interface WebhookBrokerConnector {
  readonly pluginId: string;
  readonly pluginKey: string;
  readonly processToken: symbol | null;
  instanceIdentity: () => WebhookBrokerIdentity;
  eventWakeVersion: () => 1 | null;
  setWebhookBinding(values: {
    subject: string;
    companyId: string;
    id: string;
    installationId: string;
    connectionId: string;
    grantId: string;
    active: boolean;
    accessToken?: string;
  }): Promise<void>;
  leaseEvents(values: {
    subject: string;
    companyId: string;
    eventWakeVersion?: 0 | 1;
  }): Promise<{
    leaseId: string;
    events: SealedConnectorEvents["events"];
    failedEventIds?: string[];
  } | null>;
  acknowledgeEvents(values: {
    subject: string;
    companyId: string;
    leaseId: string;
    deliveryIds: string[];
  }): Promise<number>;
  acknowledgeEventsWithReceipts(values: {
    subject: string;
    companyId: string;
    leaseId: string;
    deliveryIds: string[];
  }): Promise<{
    acknowledged: number;
    formReceipts: { deliveryId: string; receiptJws: string }[];
  }>;
  slackEventsAvailable(): Promise<boolean>;
  slackEventEnrollment(values: {
    subject: string;
    companyId: string;
    enrollment: Record<string, unknown>;
  }): Promise<unknown>;
  slackFormOperation(values: {
    subject: string;
    companyId: string;
    operation: Record<string, unknown>;
  }): Promise<unknown>;
  githubAppsAvailable(): Promise<boolean>;
  githubApp(values: {
    subject: string;
    companyId: string;
    binding: Record<string, unknown>;
  }): Promise<GitHubAppCloudState>;
  claimGitHubApp(values: {
    subject: string;
    companyId: string;
    claimId: string;
    redemptionId: string;
  }): Promise<Record<string, unknown>>;
  photonReceiverAvailable(): Promise<boolean>;
  photonReceiverOperation(values: {
    subject: string;
    companyId: string;
    operation: Record<string, unknown>;
  }): Promise<unknown>;
}

const REDACTED_MARKER = "[REDACTED]";

const SENSITIVE_RPC_KEY_PATTERN =
  /^(?:access[-_]?token|refresh[-_]?token|signing[-_]?secret|webhook[-_]?secret|bot[-_]?token|client[-_]?secret|private[-_]?key|raw[-_]?body|signature|receipt[-_]?jws|ack[-_]?receipt[-_]?jws|authorization|sealed|ct|iv|epk|cipher|ciphertext|proof|code)$/i;

const ALLOWED_CONNECTOR_ERROR_CODES = new Set([
  "CONNECTOR_UNAVAILABLE",
  "CONNECTOR_REQUEST_FAILED",
  "CONNECTOR_BAD_RESPONSE",
  "REAUTHORIZATION_REQUIRED",
  "CONNECTOR_CONFIG_INVALID",
  "CONNECTOR_BINDING_MISMATCH",
]);

const ALLOWED_BROKER_REJECTION_REASONS = new Set([
  "RETURN_ORIGIN_NOT_ENROLLED",
  "INVALID_RETURN_URI",
  "INVALID_REQUEST",
  "UNKNOWN_INSTANCE",
  "INSTANCE_APPROVAL_REQUIRED",
  "INSTANCE_SUSPENDED",
  "ENVIRONMENT_MISMATCH",
  "PROFILE_NOT_AVAILABLE",
  "PROFILE_NOT_ELIGIBLE",
  "CLAIM_NOT_AVAILABLE",
  "REQUEST_EXPIRED",
  "REQUEST_REPLAYED",
  "SIGNATURE_REJECTED",
  "AUDIENCE_MISMATCH",
  "OPERATION_MISMATCH",
  "PAYLOAD_MISMATCH",
  "MALFORMED_REQUEST",
  "UNSUPPORTED_ALGORITHM",
  "RATE_LIMITED",
  "PROVIDER_OPERATION_FAILED",
  "PROVIDER_REAUTHORIZATION_REQUIRED",
  "REVOCATION_NOT_AVAILABLE",
  "PROVIDER_CLOUD_ONLY",
  "SLACK_ENROLLMENT_GENERATION_CHANGED",
  "SLACK_ENROLLMENT_IDENTITY_CHANGED",
  "SLACK_ENROLLMENT_CHANGED",
  "SLACK_ENROLLMENT_UNSETTLED",
  "SLACK_ENROLLMENT_DISABLED",
  "SLACK_COMPANY_MISMATCH",
  "SLACK_EVENTS_UNAVAILABLE",
  "SLACK_FORM_SUBJECT_CHANGED",
  "SLACK_FORM_INSTANCE_CHANGED",
  "SLACK_FORM_ENROLLMENT_CHANGED",
  "SLACK_FORM_CREDENTIAL_CHANGED",
  "SLACK_FORM_RETIREMENT_CHANGED",
  "SLACK_FORM_RETIREMENT_PROOF_MISSING",
  "SLACK_FORM_CUSTODY_CHANGED",
  "SLACK_FORM_RETIREMENT_SIGNER_UNAVAILABLE",
  "SLACK_FORM_CANONICAL_FACT_CHANGED",
  "SLACK_FORM_CANONICAL_FACT_BUDGET_CHANGED",
  "SLACK_FORM_CANONICAL_FACT_PENDING",
]);

const UNKNOWN_BROKER_REASON = "UNKNOWN_BROKER_ERROR";
const VALID_ENVIRONMENTS = new Set<CloudStackEnvironment>(["development", "test", "staging", "production"]);
const VALID_EVENT_PROVIDERS = new Set(["github", "slack", "imessage-photon"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clampTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return WEBHOOK_BROKER_DEFAULT_TIMEOUT_MS;
  }
  return Math.min(
    WEBHOOK_BROKER_MAX_TIMEOUT_MS,
    Math.max(WEBHOOK_BROKER_MIN_TIMEOUT_MS, Math.trunc(timeoutMs)),
  );
}

function isSensitiveRpcKey(key: string): boolean {
  return SENSITIVE_RPC_KEY_PATTERN.test(key) || SECRET_LIKE_CONFIG_KEY_PATTERN.test(key);
}

/**
 * Recursively redact secret-bearing fields (webhook signing secrets, access
 * tokens, form/bot tokens, raw bodies, signatures, JWS receipts, sealed blobs)
 * before any host-side diagnostic logging.
 */
export function redactWebhookBrokerRpcPayload(value: unknown, depth = 0): unknown {
  if (depth > 8) return REDACTED_MARKER;
  if (typeof value === "string") {
    return redactSensitiveText(value);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((entry) => redactWebhookBrokerRpcPayload(entry, depth + 1));
  }
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    out[key] = isSensitiveRpcKey(key)
      ? REDACTED_MARKER
      : redactWebhookBrokerRpcPayload(child, depth + 1);
  }
  return out;
}

/**
 * Convert an untrusted plugin worker RPC failure into a fixed-code,
 * secret-free `PaperclipCloudConnectorError`. Never echoes raw worker text or
 * request payloads.
 */
export function normalizeWebhookBrokerError(
  error: unknown,
  operation: string,
): PaperclipCloudConnectorError {
  if (error instanceof PaperclipCloudConnectorError) return error;
  if (error instanceof PluginWorkerUnavailableError) {
    return new PaperclipCloudConnectorError(
      `Webhook broker plugin is unavailable (operation=${operation})`,
      "CONNECTOR_UNAVAILABLE",
    );
  }
  if (error instanceof JsonRpcCallError) {
    if (
      error.code === PLUGIN_RPC_ERROR_CODES.TIMEOUT
      || error.code === PLUGIN_RPC_ERROR_CODES.WORKER_UNAVAILABLE
    ) {
      return new PaperclipCloudConnectorError(
        `Webhook broker plugin is unavailable (operation=${operation})`,
        "CONNECTOR_UNAVAILABLE",
      );
    }
    const data = isRecord(error.data) ? error.data : null;
    const rawStatus = data && typeof data.status === "number" && Number.isSafeInteger(data.status)
      && data.status >= 100 && data.status <= 599
      ? data.status
      : undefined;
    const rawRetryAt = data && typeof data.retryAt === "number" && Number.isFinite(data.retryAt) && data.retryAt > 0
      ? data.retryAt
      : undefined;
    const rawReason = data && typeof data.brokerReason === "string" && ALLOWED_BROKER_REJECTION_REASONS.has(data.brokerReason)
      ? data.brokerReason
      : UNKNOWN_BROKER_REASON;
    const rawCode = data && typeof data.code === "string" && ALLOWED_CONNECTOR_ERROR_CODES.has(data.code)
      ? data.code
      : rawStatus === 409
        ? "REAUTHORIZATION_REQUIRED"
        : rawStatus !== undefined
          ? "CONNECTOR_REQUEST_FAILED"
          : "CONNECTOR_UNAVAILABLE";
    return new PaperclipCloudConnectorError(
      `Webhook broker plugin rejected the request (operation=${operation}, status=${rawStatus ?? "unknown"}, reason=${rawReason})`,
      rawCode,
      rawStatus,
      rawRetryAt,
      rawStatus !== undefined ? rawReason : undefined,
    );
  }
  return new PaperclipCloudConnectorError(
    `Webhook broker plugin is unavailable (operation=${operation})`,
    "CONNECTOR_UNAVAILABLE",
  );
}

function badBrokerResponse(): PaperclipCloudConnectorError {
  return new PaperclipCloudConnectorError(
    "Webhook broker plugin returned an invalid response",
    "CONNECTOR_BAD_RESPONSE",
  );
}

function parseBrokerIdentity(value: unknown): WebhookBrokerIdentity | null {
  if (!isRecord(value)) return null;
  const instanceId = value.instanceId;
  const environment = value.environment;
  if (
    typeof instanceId !== "string"
    || instanceId.length === 0
    || instanceId.length > 200
    || typeof environment !== "string"
    || !VALID_ENVIRONMENTS.has(environment as CloudStackEnvironment)
  ) {
    return null;
  }
  return Object.freeze({
    instanceId,
    environment: environment as CloudStackEnvironment,
  });
}

function readFallbackIdentity(env: NodeJS.ProcessEnv): WebhookBrokerIdentity | null {
  try {
    const config = cloudStackAuthConfigFromEnv(env);
    if (!config) return null;
    return Object.freeze({
      instanceId: config.instanceId,
      environment: config.environment,
    });
  } catch {
    return null;
  }
}

function validateLeasedEvent(value: unknown): PluginWebhookBrokerEvent {
  if (!isRecord(value)) throw badBrokerResponse();
  if (
    typeof value.id !== "string"
    || value.id.length === 0
    || typeof value.provider !== "string"
    || !VALID_EVENT_PROVIDERS.has(value.provider)
    || typeof value.event !== "string"
    || value.event.length === 0
    || !(value.action === null || typeof value.action === "string")
    || !(value.installationId === null || typeof value.installationId === "string")
    || !(value.repositoryId === null || typeof value.repositoryId === "string")
    || !isRecord(value.payload)
    || typeof value.createdAt !== "string"
    || !Array.isArray(value.bindingIds)
    || !value.bindingIds.every((id) => typeof id === "string")
  ) {
    throw badBrokerResponse();
  }
  return {
    id: value.id,
    provider: value.provider as PluginWebhookBrokerEvent["provider"],
    event: value.event,
    action: value.action,
    installationId: value.installationId,
    repositoryId: value.repositoryId,
    payload: value.payload,
    createdAt: value.createdAt,
    bindingIds: value.bindingIds,
  };
}

function parseLeaseResult(
  raw: unknown,
  requestedEventWakeVersion?: 0 | 1,
): {
  lease: { leaseId: string; events: SealedConnectorEvents["events"]; failedEventIds?: string[] } | null;
  eventWakeVersion: 1 | null;
} {
  if (raw === null || raw === undefined) {
    return { lease: null, eventWakeVersion: null };
  }
  if (!isRecord(raw)) throw badBrokerResponse();
  const parsed = raw as Partial<PluginWebhookBrokerLeaseEventsResult>;
  const eventWakeVersion = parsed.eventWakeVersion === 1 && requestedEventWakeVersion !== 0 ? 1 : null;
  if (!Array.isArray(parsed.events)) throw badBrokerResponse();
  const failedEventIds = parsed.failedEventIds === undefined
    ? []
    : Array.isArray(parsed.failedEventIds) && parsed.failedEventIds.every((id) => typeof id === "string")
      ? parsed.failedEventIds
      : (() => { throw badBrokerResponse(); })();
  if (parsed.events.length === 0 && failedEventIds.length === 0) {
    return { lease: null, eventWakeVersion };
  }
  if (typeof parsed.leaseId !== "string" || parsed.leaseId.length === 0) {
    throw badBrokerResponse();
  }
  const events = parsed.events.map(validateLeasedEvent);
  return {
    lease: {
      leaseId: parsed.leaseId,
      events,
      ...(failedEventIds.length > 0 ? { failedEventIds } : {}),
    },
    eventWakeVersion,
  };
}

function parseAvailabilityResult(raw: unknown): boolean {
  if (typeof raw === "boolean") return raw;
  if (isRecord(raw) && typeof raw.available === "boolean") return raw.available;
  throw badBrokerResponse();
}

function workerSupportsMethod(
  workerManager: PluginWorkerManager,
  pluginId: string,
  method?: WebhookBrokerMethodName,
): boolean {
  if (!method) return true;
  const worker = workerManager.getWorker?.(pluginId) as { supportedMethods?: readonly string[] } | undefined;
  if (!worker || !Array.isArray(worker.supportedMethods)) return true;
  return worker.supportedMethods.includes(method);
}

/**
 * Fast synchronous check for whether a PluginWorkerManager is registered for
 * `db` (used by synchronous broker factories before deciding whether async
 * plugin lookup can apply).
 */
export function hasRegisteredWebhookBrokerManager(
  db: Db | undefined,
  workerManager?: PluginWorkerManager | null,
): boolean {
  if (workerManager) return true;
  return Boolean(db && getRegisteredPluginWorkerManager(db));
}

/**
 * Resolve an authorized `webhooks.broker.provide` plugin for the requested scope.
 *
 * Authorization invariants (fail-closed):
 * - Plugin must be `plugins.status = 'ready'`, declare `"webhooks.broker.provide"`,
 *   and have a running worker process.
 * - For **instance-wide** calls (`companyId` omitted/null, e.g. event leasing),
 *   selection is restricted STRICTLY to operator-managed auto-installed plugins
 *   declared in `PAPERCLIP_MANAGED_CONFIG.plugins.autoInstall`. Third-party
 *   plugins can never lease cross-company event batches.
 * - For **company-scoped** calls, `pluginCompanySettings.enabled === false`
 *   disables the plugin for that company. The plugin must either have an
 *   explicit `pluginConfig` row for that company OR be operator-managed via
 *   `PAPERCLIP_MANAGED_CONFIG.plugins.autoInstall` (respecting
 *   `plugins.enabledCompanies` when that allowlist is present). Unconfigured
 *   third-party plugins fail closed.
 */
export async function resolveAuthorizedWebhookBrokerPlugin(
  db: Db,
  options: ResolveWebhookBrokerOptions = {},
): Promise<AuthorizedWebhookBrokerPlugin | null> {
  const workerManager = options.workerManager !== undefined
    ? options.workerManager
    : getRegisteredPluginWorkerManager(db);
  if (!workerManager) return null;

  const env = options.env ?? process.env;
  const readyPlugins = await db
    .select()
    .from(plugins)
    .where(eq(plugins.status, "ready"))
    .orderBy(asc(plugins.pluginKey), asc(plugins.id));

  const candidates = readyPlugins.flatMap((plugin) => {
    const manifest = plugin.manifestJson;
    if (!manifest?.capabilities?.includes("webhooks.broker.provide")) return [];
    if (!workerManager.isRunning(plugin.id)) return [];
    if (
      options.channel
      && Array.isArray(manifest.webhookBroker?.channels)
      && !manifest.webhookBroker.channels.includes(options.channel)
    ) {
      return [];
    }
    if (!workerSupportsMethod(workerManager, plugin.id, options.method)) return [];
    let managed = false;
    try {
      managed = isManagedAutoInstalledPlugin(plugin.pluginKey, env);
    } catch {
      managed = false;
    }
    return [{
      pluginId: plugin.id,
      pluginKey: plugin.pluginKey,
      manifest,
      workerManager,
      processToken: workerManager.getWorker?.(plugin.id)?.processToken ?? null,
      managed,
    }];
  });

  if (candidates.length === 0) return null;

  const companyId = options.companyId?.trim() || null;
  if (!companyId) {
    // Instance-wide operations (event leasing, global availability) are strictly
    // restricted to operator-managed auto-installed plugins.
    return candidates.find((candidate) => candidate.managed) ?? null;
  }

  // Prefer operator-managed auto-installed plugins first, then deterministic key order.
  const ordered = [
    ...candidates.filter((candidate) => candidate.managed),
    ...candidates.filter((candidate) => !candidate.managed),
  ];
  const candidateIds = ordered.map((candidate) => candidate.pluginId);

  const [companySettingsRows, companyConfigRows] = await Promise.all([
    db
      .select({
        pluginId: pluginCompanySettings.pluginId,
        enabled: pluginCompanySettings.enabled,
      })
      .from(pluginCompanySettings)
      .where(
        and(
          inArray(pluginCompanySettings.pluginId, candidateIds),
          eq(pluginCompanySettings.companyId, companyId),
        ),
      ),
    db
      .select({
        pluginId: pluginConfig.pluginId,
      })
      .from(pluginConfig)
      .where(
        and(
          inArray(pluginConfig.pluginId, candidateIds),
          eq(pluginConfig.companyId, companyId),
        ),
      ),
  ]);

  const disabledIds = new Set(
    companySettingsRows.filter((row) => row.enabled === false).map((row) => row.pluginId),
  );
  const configuredIds = new Set(companyConfigRows.map((row) => row.pluginId));

  for (const candidate of ordered) {
    if (disabledIds.has(candidate.pluginId)) continue;
    if (configuredIds.has(candidate.pluginId)) return candidate;
    if (candidate.managed) {
      let scoped = false;
      let enabledForCompany = false;
      try {
        scoped = hasManagedPluginEnabledCompaniesScope(candidate.pluginKey, env);
        enabledForCompany = !scoped || managedPluginEnabledCompanies(candidate.pluginKey, env).includes(companyId);
      } catch {
        enabledForCompany = false;
      }
      if (enabledForCompany) return candidate;
    }
  }

  return null;
}

async function callBrokerWithTimeout<M extends HostToWorkerMethodName & WebhookBrokerMethodName>(
  plugin: AuthorizedWebhookBrokerPlugin,
  method: M,
  params: HostToWorkerMethods[M][0],
  timeoutMs: number,
  operationLabel: string,
): Promise<HostToWorkerMethods[M][1]> {
  const boundedTimeoutMs = clampTimeoutMs(timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      plugin.workerManager.call(plugin.pluginId, method, params, boundedTimeoutMs),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new JsonRpcCallError({
              code: PLUGIN_RPC_ERROR_CODES.TIMEOUT,
              message: `Webhook broker RPC "${method}" timed out after ${boundedTimeoutMs}ms`,
            }),
          );
        }, boundedTimeoutMs);
      }),
    ]);
  } catch (error) {
    const normalized = normalizeWebhookBrokerError(error, operationLabel);
    logger.warn(
      {
        pluginId: plugin.pluginId,
        pluginKey: plugin.pluginKey,
        method,
        operation: operationLabel,
        code: normalized.code,
        status: normalized.status,
        brokerReason: normalized.brokerReason,
        paramsSummary: redactWebhookBrokerRpcPayload({
          companyId: isRecord(params) ? params.companyId : undefined,
          channel: isRecord(params) ? params.channel : undefined,
        }),
      },
      "Webhook broker plugin RPC failed",
    );
    throw normalized;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Wrap an authorized `webhooks.broker.provide` plugin in the Core webhook &
 * channel broker connector interface.
 *
 * The plugin is strictly an untrusted transport/crypto broker; Core retains all
 * provider signature verification, delivery idempotency, and idle-wake checks.
 */
export function createWebhookBrokerConnectorFromPlugin(
  plugin: AuthorizedWebhookBrokerPlugin,
  options: {
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    initialIdentity?: WebhookBrokerIdentity | null;
  } = {},
): WebhookBrokerConnector {
  const env = options.env ?? process.env;
  const timeoutMs = clampTimeoutMs(options.timeoutMs);
  let cachedIdentity: WebhookBrokerIdentity | null = options.initialIdentity ?? readFallbackIdentity(env);
  let trackedEventWakeVersion: 1 | null = null;

  return {
    pluginId: plugin.pluginId,
    pluginKey: plugin.pluginKey,
    processToken: plugin.processToken,
    instanceIdentity(): WebhookBrokerIdentity {
      if (!cachedIdentity) {
        cachedIdentity = readFallbackIdentity(env);
      }
      if (!cachedIdentity) {
        throw new PaperclipCloudConnectorError(
          "Webhook broker instance identity is unavailable",
          "CONNECTOR_CONFIG_INCOMPLETE",
        );
      }
      return cachedIdentity;
    },
    eventWakeVersion(): 1 | null {
      return trackedEventWakeVersion;
    },
    async setWebhookBinding(values): Promise<void> {
      if (values.active && !values.accessToken) {
        throw new PaperclipCloudConnectorError(
          "GitHub access token is required to authorize a webhook binding",
          "CONNECTOR_CONFIG_INVALID",
        );
      }
      await callBrokerWithTimeout(
        plugin,
        "setWebhookBinding",
        {
          subject: values.subject,
          companyId: values.companyId,
          id: values.id,
          installationId: values.installationId,
          connectionId: values.connectionId,
          grantId: values.grantId,
          active: values.active,
          ...(values.active ? { accessToken: values.accessToken } : {}),
        },
        timeoutMs,
        "webhook-bind",
      );
    },
    async leaseEvents(values) {
      const raw = await callBrokerWithTimeout(
        plugin,
        "leaseBrokerEvents",
        {
          subject: values.subject,
          companyId: values.companyId,
          ...(values.eventWakeVersion !== undefined ? { eventWakeVersion: values.eventWakeVersion } : {}),
        },
        timeoutMs,
        "event-lease",
      );
      const parsed = parseLeaseResult(raw, values.eventWakeVersion);
      trackedEventWakeVersion = parsed.eventWakeVersion;
      return parsed.lease;
    },
    async acknowledgeEvents(values): Promise<number> {
      const raw = await callBrokerWithTimeout(
        plugin,
        "acknowledgeBrokerEvents",
        {
          subject: values.subject,
          companyId: values.companyId,
          leaseId: values.leaseId,
          deliveryIds: values.deliveryIds,
          includeFormReceipts: false,
        },
        timeoutMs,
        "event-ack",
      );
      if (!isRecord(raw) || typeof raw.acknowledged !== "number" || !Number.isSafeInteger(raw.acknowledged) || raw.acknowledged < 0) {
        throw badBrokerResponse();
      }
      return raw.acknowledged;
    },
    async acknowledgeEventsWithReceipts(values) {
      const raw = await callBrokerWithTimeout(
        plugin,
        "acknowledgeBrokerEvents",
        {
          subject: values.subject,
          companyId: values.companyId,
          leaseId: values.leaseId,
          deliveryIds: values.deliveryIds,
          includeFormReceipts: true,
        },
        timeoutMs,
        "event-ack",
      );
      if (
        !isRecord(raw)
        || typeof raw.acknowledged !== "number"
        || !Number.isSafeInteger(raw.acknowledged)
        || raw.acknowledged < 0
        || !Array.isArray(raw.formReceipts)
        || raw.formReceipts.length > 50
      ) {
        throw badBrokerResponse();
      }
      const seen = new Set<string>();
      const formReceipts = raw.formReceipts.map((entry: unknown) => {
        if (
          !isRecord(entry)
          || Object.keys(entry).sort().join() !== "deliveryId,receiptJws"
          || typeof entry.deliveryId !== "string"
          || !/^slack_form_[a-f0-9]{64}$/.test(entry.deliveryId)
          || !values.deliveryIds.includes(entry.deliveryId)
          || seen.has(entry.deliveryId)
          || typeof entry.receiptJws !== "string"
          || Buffer.byteLength(entry.receiptJws, "ascii") > 12_000
        ) {
          throw badBrokerResponse();
        }
        seen.add(entry.deliveryId);
        return { deliveryId: entry.deliveryId, receiptJws: entry.receiptJws };
      });
      if (values.deliveryIds.filter((id) => /^slack_form_[a-f0-9]{64}$/.test(id)).some((id) => !seen.has(id))) {
        throw badBrokerResponse();
      }
      return { acknowledged: raw.acknowledged, formReceipts };
    },
    async slackEventsAvailable(): Promise<boolean> {
      const raw = await callBrokerWithTimeout(
        plugin,
        "runChannelBrokerOperation",
        {
          channel: "slack-events",
          subject: "instance-capabilities",
          companyId: "instance-capabilities",
          operation: { kind: "availability" },
        },
        timeoutMs,
        "slack-events",
      );
      return parseAvailabilityResult(raw);
    },
    async slackEventEnrollment(values): Promise<unknown> {
      return await callBrokerWithTimeout(
        plugin,
        "runChannelBrokerOperation",
        {
          channel: "slack-events",
          subject: values.subject,
          companyId: values.companyId,
          operation: { kind: "enrollment", enrollment: values.enrollment },
        },
        timeoutMs,
        "slack-events",
      );
    },
    async slackFormOperation(values): Promise<unknown> {
      const raw = await callBrokerWithTimeout(
        plugin,
        "runChannelBrokerOperation",
        {
          channel: "slack-forms",
          subject: values.subject,
          companyId: values.companyId,
          operation: values.operation,
        },
        timeoutMs,
        "slack-forms",
      );
      if (!isRecord(raw)) throw badBrokerResponse();
      if (values.operation.kind === "receipt" && values.operation.refreshAckReceipt !== undefined) {
        if (
          values.operation.acceptedAckReceipt !== undefined
          || values.operation.releaseAckFact !== undefined
          || Object.keys(raw).join() !== "ackReceiptJws"
          || typeof raw.ackReceiptJws !== "string"
          || Buffer.byteLength(raw.ackReceiptJws, "ascii") > 12_000
          || !/^[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+[.][A-Za-z0-9_-]+$/.test(raw.ackReceiptJws)
        ) {
          throw badBrokerResponse();
        }
      } else if (values.operation.kind === "receipt" && values.operation.releaseAckFact !== undefined) {
        if (
          values.operation.acceptedAckReceipt !== undefined
          || Object.keys(raw).join() !== "releasedAckDigest"
          || typeof raw.releasedAckDigest !== "string"
          || !/^[a-f0-9]{64}$/.test(raw.releasedAckDigest)
        ) {
          throw badBrokerResponse();
        }
      } else if (values.operation.kind === "receipt" && values.operation.acceptedAckReceipt !== undefined) {
        if (
          Object.keys(raw).sort().join() !== "acceptedReceiptDigest,needsTerminalOriginal"
          || typeof raw.acceptedReceiptDigest !== "string"
          || !/^[a-f0-9]{64}$/.test(raw.acceptedReceiptDigest)
          || typeof raw.needsTerminalOriginal !== "boolean"
        ) {
          throw badBrokerResponse();
        }
      }
      return raw;
    },
    async githubAppsAvailable(): Promise<boolean> {
      const raw = await callBrokerWithTimeout(
        plugin,
        "runChannelBrokerOperation",
        {
          channel: "github-app",
          subject: "instance-capabilities",
          companyId: "instance-capabilities",
          operation: { kind: "availability" },
        },
        timeoutMs,
        "github-app",
      );
      return parseAvailabilityResult(raw);
    },
    async githubApp(values): Promise<GitHubAppCloudState> {
      const raw = await callBrokerWithTimeout(
        plugin,
        "runChannelBrokerOperation",
        {
          channel: "github-app",
          subject: values.subject,
          companyId: values.companyId,
          operation: { kind: "binding", binding: values.binding },
        },
        timeoutMs,
        "github-app",
      );
      if (!isRecord(raw)) throw badBrokerResponse();
      return raw as unknown as GitHubAppCloudState;
    },
    async claimGitHubApp(values): Promise<Record<string, unknown>> {
      const raw = await callBrokerWithTimeout(
        plugin,
        "runChannelBrokerOperation",
        {
          channel: "github-app",
          subject: values.subject,
          companyId: values.companyId,
          operation: {
            kind: "claim",
            claimId: values.claimId,
            redemptionId: values.redemptionId,
          },
        },
        timeoutMs,
        "github-app",
      );
      if (!isRecord(raw)) throw badBrokerResponse();
      return raw;
    },
    async photonReceiverAvailable(): Promise<boolean> {
      const raw = await callBrokerWithTimeout(
        plugin,
        "runChannelBrokerOperation",
        {
          channel: "photon-receiver",
          subject: "instance-capabilities",
          companyId: "instance-capabilities",
          operation: { kind: "availability" },
        },
        timeoutMs,
        "photon-receiver",
      );
      return parseAvailabilityResult(raw);
    },
    async photonReceiverOperation(values): Promise<unknown> {
      const raw = await callBrokerWithTimeout(
        plugin,
        "runChannelBrokerOperation",
        {
          channel: "photon-receiver",
          subject: values.subject,
          companyId: values.companyId,
          operation: values.operation,
        },
        timeoutMs,
        "photon-receiver",
      );
      if (!isRecord(raw)) throw badBrokerResponse();
      return raw;
    },
  };
}

async function resolvePluginBrokerIdentity(
  plugin: AuthorizedWebhookBrokerPlugin,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  channel?: WebhookBrokerChannel,
): Promise<WebhookBrokerIdentity | null> {
  const fromEnv = readFallbackIdentity(env);
  if (fromEnv) return fromEnv;
  if (!workerSupportsMethod(plugin.workerManager, plugin.pluginId, "runChannelBrokerOperation")) {
    return null;
  }
  const probeChannel: WebhookBrokerChannel =
    channel ?? plugin.manifest.webhookBroker?.channels?.[0] ?? "slack-events";
  try {
    const raw = await callBrokerWithTimeout(
      plugin,
      "runChannelBrokerOperation",
      {
        channel: probeChannel,
        subject: "instance-identity",
        companyId: "instance-identity",
        operation: { kind: "identity" },
      },
      Math.min(timeoutMs, 5_000),
      "identity",
    );
    return parseBrokerIdentity(raw);
  } catch {
    return null;
  }
}

export async function resolveInstanceWebhookBrokerConnector(
  db: Db,
  options: Omit<ResolveWebhookBrokerOptions, "companyId"> = {},
): Promise<WebhookBrokerConnector | null> {
  const plugin = await resolveAuthorizedWebhookBrokerPlugin(db, {
    ...options,
    companyId: null,
  });
  if (!plugin) return null;
  const env = options.env ?? process.env;
  const timeoutMs = clampTimeoutMs(options.timeoutMs);
  const initialIdentity = await resolvePluginBrokerIdentity(plugin, env, timeoutMs, options.channel);
  return createWebhookBrokerConnectorFromPlugin(plugin, { env, timeoutMs, initialIdentity });
}

export async function resolveCompanyWebhookBrokerConnector(
  db: Db,
  companyId: string,
  options: Omit<ResolveWebhookBrokerOptions, "companyId"> = {},
): Promise<WebhookBrokerConnector | null> {
  const plugin = await resolveAuthorizedWebhookBrokerPlugin(db, {
    ...options,
    companyId,
  });
  if (!plugin) return null;
  const env = options.env ?? process.env;
  const timeoutMs = clampTimeoutMs(options.timeoutMs);
  const initialIdentity = await resolvePluginBrokerIdentity(plugin, env, timeoutMs, options.channel);
  return createWebhookBrokerConnectorFromPlugin(plugin, { env, timeoutMs, initialIdentity });
}
