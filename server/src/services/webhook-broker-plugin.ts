import type { Db } from "@paperclipai/db";
import type {
  GitHubAppCloudState,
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
  PaperclipCloudConnectorError,
  type SealedConnectorEvents,
} from "./paperclip-cloud-connector.js";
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
import {
  hasRegisteredWebhookBrokerManager,
  isOperatorTrustedWebhookBrokerPlugin,
  listCompanyScopedWebhookBrokerPlugins,
  listManagedWebhookBrokerPlugins,
  resolveAuthorizedWebhookBrokerPlugin,
  resolveAuthorizedWebhookBrokersForCompanies,
  workerSupportsMethod,
  type AuthorizedWebhookBrokerPlugin,
  type ResolveWebhookBrokerOptions,
  type WebhookBrokerMethodName,
} from "./webhook-broker-plugin-selection.js";

export {
  hasRegisteredWebhookBrokerManager,
  isOperatorTrustedWebhookBrokerPlugin,
  listCompanyScopedWebhookBrokerPlugins,
  listManagedWebhookBrokerPlugins,
  normalizeWebhookBrokerError,
  redactWebhookBrokerRpcPayload,
  resolveAuthorizedWebhookBrokerPlugin,
  resolveAuthorizedWebhookBrokersForCompanies,
  workerSupportsMethod,
  type AuthorizedWebhookBrokerPlugin,
  type ResolveWebhookBrokerOptions,
  type WebhookBrokerIdentity,
  type WebhookBrokerIdentityResolution,
  type WebhookBrokerMethodName,
};

export const WEBHOOK_BROKER_DEFAULT_TIMEOUT_MS = 15_000;
export const WEBHOOK_BROKER_MIN_TIMEOUT_MS = 100;
export const WEBHOOK_BROKER_MAX_TIMEOUT_MS = 30_000;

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

export async function probeWebhookBrokerPluginIdentityStatus(
  plugin: AuthorizedWebhookBrokerPlugin,
  options: {
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    channel?: WebhookBrokerChannel;
    now?: () => Date;
  } = {},
): Promise<WebhookBrokerIdentityResolution> {
  return probePluginBrokerIdentityDetailed(
    plugin,
    options.env ?? process.env,
    clampTimeoutMs(options.timeoutMs),
    options.channel,
    options.now,
  );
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
