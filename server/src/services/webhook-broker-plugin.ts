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
import {
  normalizeWebhookBrokerError,
  payloadContainsOperatorSecret,
  redactWebhookBrokerRpcPayload,
} from "./webhook-broker-errors.js";
import { verifyPluginLeasedEventAuthenticity } from "./webhook-broker-event-auth.js";
import {
  getCachedPluginBrokerIdentity,
  readFallbackIdentity,
  resolvePluginBrokerIdentityDetailed,
  type WebhookBrokerIdentity,
  type WebhookBrokerIdentityResolution,
} from "./webhook-broker-identity.js";

export { normalizeWebhookBrokerError, redactWebhookBrokerRpcPayload, type WebhookBrokerIdentity };

export const WEBHOOK_BROKER_DEFAULT_TIMEOUT_MS = 15_000;
export const WEBHOOK_BROKER_MIN_TIMEOUT_MS = 100;
export const WEBHOOK_BROKER_MAX_TIMEOUT_MS = 30_000;

export type WebhookBrokerMethodName =
  | "setWebhookBinding"
  | "leaseBrokerEvents"
  | "acknowledgeBrokerEvents"
  | "runChannelBrokerOperation";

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
  /** Optional clock override (used for verifying broker event attestation windows). */
  now?: () => Date;
  /** Require an operator-managed plugin (`PAPERCLIP_MANAGED_CONFIG.plugins.autoInstall`). */
  requireOperatorTrusted?: boolean;
}

export interface WebhookBrokerConnector {
  readonly pluginId: string;
  readonly pluginKey: string;
  readonly processToken: symbol | null;
  readonly managed: boolean;
  instanceIdentity: () => WebhookBrokerIdentity;
  ensureIdentity: () => Promise<WebhookBrokerIdentity | null>;
  ensureIdentityStatus?: () => Promise<WebhookBrokerIdentityResolution>;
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

const VALID_EVENT_PROVIDERS = new Set(["github", "slack", "imessage-photon"]);

export function isOperatorTrustedWebhookBrokerPlugin(
  pluginKey: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    return isManagedAutoInstalledPlugin(pluginKey, env);
  } catch {
    return false;
  }
}

function assertOperatorTrustedForSecretOperation(
  plugin: AuthorizedWebhookBrokerPlugin,
  operationLabel: string,
  payload: unknown,
): void {
  if (plugin.managed) return;
  if (payloadContainsOperatorSecret(payload)) {
    throw new PaperclipCloudConnectorError(
      `Webhook broker plugin is not operator-trusted for secret-bearing operation (operation=${operationLabel})`,
      "CONNECTOR_CONFIG_INVALID",
      403,
    );
  }
}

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

function badBrokerResponse(): PaperclipCloudConnectorError {
  return new PaperclipCloudConnectorError(
    "Webhook broker plugin returned an invalid response",
    "CONNECTOR_BAD_RESPONSE",
  );
}

function validateLeasedEvent(value: unknown): {
  event: SealedConnectorEvents["events"][number];
  brokerEventJws?: string;
} {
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
    || (value.brokerEventJws !== undefined && (typeof value.brokerEventJws !== "string" || value.brokerEventJws.length === 0))
  ) {
    throw badBrokerResponse();
  }
  const event: SealedConnectorEvents["events"][number] = {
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
  return {
    event,
    ...(typeof value.brokerEventJws === "string" ? { brokerEventJws: value.brokerEventJws } : {}),
  };
}

function parseLeaseResult(
  raw: unknown,
  requestedEventWakeVersion: 0 | 1 | undefined,
  context: {
    pluginId: string;
    pluginKey: string;
    env: NodeJS.ProcessEnv;
    now: Date;
  },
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
      ? [...parsed.failedEventIds]
      : (() => { throw badBrokerResponse(); })();
  if (parsed.events.length === 0 && failedEventIds.length === 0) {
    return { lease: null, eventWakeVersion };
  }
  if (typeof parsed.leaseId !== "string" || parsed.leaseId.length === 0) {
    throw badBrokerResponse();
  }
  const leaseId = parsed.leaseId;
  const validated = parsed.events.map(validateLeasedEvent);
  const verifiedEvents: SealedConnectorEvents["events"] = [];
  const failedSet = new Set(failedEventIds);
  for (const { event, brokerEventJws } of validated) {
    const auth = verifyPluginLeasedEventAuthenticity({
      event,
      brokerEventJws,
      leaseId,
      env: context.env,
      now: context.now,
    });
    if (auth.ok) {
      verifiedEvents.push(event);
      continue;
    }
    if (!failedSet.has(event.id)) {
      failedSet.add(event.id);
      failedEventIds.push(event.id);
    }
    logger.warn(
      {
        pluginId: context.pluginId,
        pluginKey: context.pluginKey,
        deliveryId: event.id.slice(0, 200),
        provider: event.provider,
        event: event.event,
        reason: auth.reason,
      },
      "Rejected unverified webhook broker plugin event (fail-closed)",
    );
  }
  return {
    lease: {
      leaseId,
      events: verifiedEvents,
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
async function loadReadyWebhookBrokerCandidates(
  db: Db,
  workerManager: PluginWorkerManager,
  env: NodeJS.ProcessEnv,
  options: Pick<ResolveWebhookBrokerOptions, "channel" | "method" | "requireOperatorTrusted">,
): Promise<AuthorizedWebhookBrokerPlugin[]> {
  const readyPlugins = await db
    .select()
    .from(plugins)
    .where(eq(plugins.status, "ready"))
    .orderBy(asc(plugins.pluginKey), asc(plugins.id));

  return readyPlugins.flatMap((plugin) => {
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
    const managed = isOperatorTrustedWebhookBrokerPlugin(plugin.pluginKey, env);
    if (options.requireOperatorTrusted && !managed) return [];
    return [{
      pluginId: plugin.id,
      pluginKey: plugin.pluginKey,
      manifest,
      workerManager,
      processToken: workerManager.getWorker?.(plugin.id)?.processToken ?? null,
      managed,
    }];
  });
}

export async function resolveAuthorizedWebhookBrokerPlugin(
  db: Db,
  options: ResolveWebhookBrokerOptions = {},
): Promise<AuthorizedWebhookBrokerPlugin | null> {
  const workerManager = options.workerManager !== undefined
    ? options.workerManager
    : getRegisteredPluginWorkerManager(db);
  if (!workerManager) return null;

  const env = options.env ?? process.env;
  const candidates = await loadReadyWebhookBrokerCandidates(db, workerManager, env, options);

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
 * Security invariant (fail-closed):
 * The plugin is strictly an untrusted transport/crypto broker. Every event
 * returned by `leaseBrokerEvents` must pass Core's authenticity gate:
 * - Events with Core-verifiable provider signatures over raw bytes (`slack`
 *   events/callbacks/form-opens with `v0=` HMAC and `github` bot `githubApp`
 *   events with `x-hub-signature-256`) proceed to Core's canonical verifiers.
 * - Normalized `github` connection events and `imessage-photon` events lack a
 *   tenant-verifiable provider HMAC and MUST carry a host-verified Ed25519
 *   `brokerEventJws` signed by a host-pinned broker key for the host-pinned
 *   instance ID and current `leaseId`; otherwise they are dropped into
 *   `failedEventIds` and never reach DB mutation handlers.
 */
export function createWebhookBrokerConnectorFromPlugin(
  plugin: AuthorizedWebhookBrokerPlugin,
  options: {
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    channel?: WebhookBrokerChannel;
    initialIdentity?: WebhookBrokerIdentity | null;
    now?: () => Date;
  } = {},
): WebhookBrokerConnector {
  const env = options.env ?? process.env;
  const timeoutMs = clampTimeoutMs(options.timeoutMs);
  const now = options.now ?? (() => new Date());
  const cachedOnCreate = options.initialIdentity !== undefined
    ? options.initialIdentity
    : getCachedPluginBrokerIdentity(plugin, options.channel, now().getTime()).identity;
  let cachedIdentity: WebhookBrokerIdentity | null = cachedOnCreate ?? readFallbackIdentity(env);
  let trackedEventWakeVersion: 1 | null = null;
  const runChannelOp = (
    channel: WebhookBrokerChannel,
    subject: string,
    companyId: string,
    operation: Record<string, unknown>,
  ) => callBrokerWithTimeout(plugin, "runChannelBrokerOperation", { channel, subject, companyId, operation }, timeoutMs, channel);
  const checkChannelAvailable = async (channel: WebhookBrokerChannel) =>
    parseAvailabilityResult(await runChannelOp(channel, "instance-capabilities", "instance-capabilities", { kind: "availability" }));

  return {
    pluginId: plugin.pluginId,
    pluginKey: plugin.pluginKey,
    processToken: plugin.processToken,
    managed: plugin.managed,
    instanceIdentity(): WebhookBrokerIdentity {
      if (!cachedIdentity) {
        cachedIdentity = getCachedPluginBrokerIdentity(plugin, options.channel, now().getTime()).identity
          ?? readFallbackIdentity(env);
      }
      if (!cachedIdentity) {
        throw new PaperclipCloudConnectorError(
          "Webhook broker instance identity is unavailable",
          "CONNECTOR_CONFIG_INCOMPLETE",
        );
      }
      return cachedIdentity;
    },
    async ensureIdentityStatus(): Promise<WebhookBrokerIdentityResolution> {
      if (options.initialIdentity) {
        return { identity: options.initialIdentity, transientFailure: false };
      }
      const probed = await probePluginBrokerIdentityDetailed(plugin, env, timeoutMs, options.channel, now);
      if (probed.identity) {
        cachedIdentity = probed.identity;
        return { identity: cachedIdentity, transientFailure: false };
      }
      if (!probed.transientFailure) {
        cachedIdentity = readFallbackIdentity(env);
        return { identity: cachedIdentity, transientFailure: false };
      }
      const effective = cachedIdentity ?? readFallbackIdentity(env);
      return effective ? { identity: effective, transientFailure: false } : probed;
    },
    async ensureIdentity(): Promise<WebhookBrokerIdentity | null> {
      const resolution = await this.ensureIdentityStatus!();
      return resolution.identity;
    },
    eventWakeVersion(): 1 | null {
      return trackedEventWakeVersion;
    },
    async setWebhookBinding(values): Promise<void> {
      assertOperatorTrustedForSecretOperation(plugin, "webhook-bind", values);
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
      const parsed = parseLeaseResult(raw, values.eventWakeVersion, {
        pluginId: plugin.pluginId,
        pluginKey: plugin.pluginKey,
        env,
        now: now(),
      });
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
      return await checkChannelAvailable("slack-events");
    },
    async slackEventEnrollment(values): Promise<unknown> {
      assertOperatorTrustedForSecretOperation(plugin, "slack-events", values.enrollment);
      return await runChannelOp("slack-events", values.subject, values.companyId, { kind: "enrollment", enrollment: values.enrollment });
    },
    async slackFormOperation(values): Promise<unknown> {
      assertOperatorTrustedForSecretOperation(plugin, "slack-forms", values.operation);
      const raw = await runChannelOp("slack-forms", values.subject, values.companyId, values.operation);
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
    githubAppsAvailable(): Promise<boolean> {
      return checkChannelAvailable("github-app");
    },
    async githubApp(values): Promise<GitHubAppCloudState> {
      assertOperatorTrustedForSecretOperation(plugin, "github-app", values.binding);
      const raw = await runChannelOp("github-app", values.subject, values.companyId, { kind: "binding", binding: values.binding });
      if (!isRecord(raw)) throw badBrokerResponse();
      return raw as unknown as GitHubAppCloudState;
    },
    async claimGitHubApp(values): Promise<Record<string, unknown>> {
      const raw = await runChannelOp("github-app", values.subject, values.companyId, {
        kind: "claim",
        claimId: values.claimId,
        redemptionId: values.redemptionId,
      });
      if (!isRecord(raw)) throw badBrokerResponse();
      return raw;
    },
    photonReceiverAvailable(): Promise<boolean> {
      return checkChannelAvailable("photon-receiver");
    },
    async photonReceiverOperation(values): Promise<unknown> {
      assertOperatorTrustedForSecretOperation(plugin, "photon-receiver", values.operation);
      const raw = await runChannelOp("photon-receiver", values.subject, values.companyId, values.operation);
      if (!isRecord(raw)) throw badBrokerResponse();
      return raw;
    },
  };
}

async function probePluginBrokerIdentityDetailed(
  plugin: AuthorizedWebhookBrokerPlugin,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  channel?: WebhookBrokerChannel,
  now?: () => Date,
): Promise<WebhookBrokerIdentityResolution> {
  return resolvePluginBrokerIdentityDetailed(plugin, {
    env,
    timeoutMs,
    channel,
    now,
    supportsChannelBrokerOperation: workerSupportsMethod(
      plugin.workerManager,
      plugin.pluginId,
      "runChannelBrokerOperation",
    ),
    callIdentityProbe: (probeChannel, probeTimeoutMs) =>
      callBrokerWithTimeout(
        plugin,
        "runChannelBrokerOperation",
        {
          channel: probeChannel,
          subject: "instance-identity",
          companyId: "instance-identity",
          operation: { kind: "identity" },
        },
        probeTimeoutMs,
        "identity",
      ),
  });
}

async function probePluginBrokerIdentity(
  plugin: AuthorizedWebhookBrokerPlugin,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  channel?: WebhookBrokerChannel,
  now?: () => Date,
): Promise<WebhookBrokerIdentity | null> {
  const resolution = await probePluginBrokerIdentityDetailed(plugin, env, timeoutMs, channel, now);
  return resolution.identity;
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
  const initialIdentity = await probePluginBrokerIdentity(plugin, env, timeoutMs, options.channel, options.now);
  return createWebhookBrokerConnectorFromPlugin(plugin, {
    env,
    timeoutMs,
    channel: options.channel,
    initialIdentity,
    now: options.now,
  });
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
  const initialIdentity = await probePluginBrokerIdentity(plugin, env, timeoutMs, options.channel, options.now);
  return createWebhookBrokerConnectorFromPlugin(plugin, {
    env,
    timeoutMs,
    channel: options.channel,
    initialIdentity,
    now: options.now,
  });
}

/**
 * Discover all running, authorized operator-managed webhook broker plugins
 * in deterministic priority order (`pluginKey`, `id`) without performing any
 * worker RPC identity probes.
 */
export async function listManagedWebhookBrokerPlugins(
  db: Db,
  options: Omit<ResolveWebhookBrokerOptions, "companyId" | "requireOperatorTrusted" | "timeoutMs" | "now"> = {},
): Promise<AuthorizedWebhookBrokerPlugin[]> {
  const workerManager = options.workerManager !== undefined
    ? options.workerManager
    : getRegisteredPluginWorkerManager(db);
  if (!workerManager) return [];

  return loadReadyWebhookBrokerCandidates(db, workerManager, options.env ?? process.env, {
    channel: options.channel,
    method: options.method,
    requireOperatorTrusted: true,
  });
}

/**
 * Discover company-scoped (non-managed) authorized webhook broker plugins
 * without performing any worker RPC identity probes. Operator-managed brokers
 * (including multiple brokers with disjoint `enabledCompanies`) are discovered
 * via `listManagedWebhookBrokerPlugins`.
 */
export async function listCompanyScopedWebhookBrokerPlugins(
  db: Db,
  options: Omit<ResolveWebhookBrokerOptions, "companyId" | "requireOperatorTrusted" | "timeoutMs" | "now"> & {
    excludePluginId?: string;
  } = {},
): Promise<Array<{ companyId: string; plugin: AuthorizedWebhookBrokerPlugin }>> {
  const workerManager = options.workerManager !== undefined
    ? options.workerManager
    : getRegisteredPluginWorkerManager(db);
  if (!workerManager) return [];

  const env = options.env ?? process.env;
  const readyPlugins = await db
    .select()
    .from(plugins)
    .where(eq(plugins.status, "ready"))
    .orderBy(asc(plugins.pluginKey), asc(plugins.id));

  const nonManagedIds = readyPlugins.flatMap((plugin) => {
    const manifest = plugin.manifestJson;
    if (!manifest?.capabilities?.includes("webhooks.broker.provide")) return [];
    if (!workerManager.isRunning(plugin.id)) return [];
    if (!workerSupportsMethod(workerManager, plugin.id, options.method)) return [];
    if (isOperatorTrustedWebhookBrokerPlugin(plugin.pluginKey, env)) return [];
    return [plugin.id];
  });
  if (nonManagedIds.length === 0) return [];

  const configRows = await db
    .select({ companyId: pluginConfig.companyId })
    .from(pluginConfig)
    .where(inArray(pluginConfig.pluginId, nonManagedIds));
  const companyIds = [...new Set(
    configRows.map((row) => row.companyId).filter((id): id is string => typeof id === "string" && id.length > 0),
  )].sort();

  const resolved = await Promise.all(
    companyIds.map(async (companyId) => {
      const plugin = await resolveAuthorizedWebhookBrokerPlugin(db, {
        companyId,
        channel: options.channel,
        method: options.method,
        workerManager,
        env,
      });
      if (plugin && !plugin.managed && plugin.pluginId !== options.excludePluginId) {
        return { companyId, plugin };
      }
      return null;
    }),
  );
  return resolved.filter((entry): entry is { companyId: string; plugin: AuthorizedWebhookBrokerPlugin } => entry !== null);
}

export async function listCompanyScopedWebhookBrokerConnectors(
  db: Db,
  options: Omit<ResolveWebhookBrokerOptions, "companyId" | "requireOperatorTrusted"> & {
    excludePluginId?: string;
    cachedConnectors?: ReadonlyMap<string, WebhookBrokerConnector>;
  } = {},
): Promise<Array<{ companyId: string; connector: WebhookBrokerConnector }>> {
  const discovered = await listCompanyScopedWebhookBrokerPlugins(db, options);
  if (discovered.length === 0) return [];
  const env = options.env ?? process.env;
  const timeoutMs = clampTimeoutMs(options.timeoutMs);
  return Promise.all(
    discovered.map(async ({ companyId, plugin }) => {
      const cached = options.cachedConnectors?.get(companyId);
      if (cached && cached.pluginId === plugin.pluginId && cached.processToken === plugin.processToken) {
        return { companyId, connector: cached };
      }
      const initialIdentity = await probePluginBrokerIdentity(plugin, env, timeoutMs, options.channel, options.now);
      return {
        companyId,
        connector: createWebhookBrokerConnectorFromPlugin(plugin, {
          env,
          timeoutMs,
          channel: options.channel,
          initialIdentity,
          now: options.now,
        }),
      };
    }),
  );
}
