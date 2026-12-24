import { and, asc, eq } from "drizzle-orm";
import { pluginCompanySettings, pluginConfig, plugins, type Db } from "@paperclipai/db";
import {
  JsonRpcCallError,
  PLUGIN_RPC_ERROR_CODES,
  type OAuthBrokerClaimCredentialsResult,
  type OAuthBrokerCredentialsPayload,
  type OAuthBrokerStartAuthorizationResult,
  type OAuthBrokerStartMcpOAuthRelaySessionResult,
} from "@paperclipai/plugin-sdk";
import { logger } from "../middleware/logger.js";
import { type ManagedConfigEnv } from "./managed-config.js";
import { managedPluginEnabledCompanies } from "./managed-plugin-worker-env.js";
import {
  isSafeRecord,
  mapWorkerRpcError,
  normalizeCredentialsPayload,
  normalizeMcpRelayCallbackPayload,
  normalizeMcpRelaySessionResult,
  normalizeStartAuthorizationResult,
  normalizeStatusResult,
  type NormalizedBrokerStatus,
} from "./oauth-broker-plugin-validation.js";
import {
  LEGACY_OAUTH_BROKER_ID,
  PAPERCLIP_CLOUD_GRANT_REVOCATION_OUTCOMES,
  PaperclipCloudConnectorError,
  type PaperclipCloudConnector,
  type PaperclipCloudConnectorProfileId,
  type PaperclipCloudGrantRevocationOutcome,
  type SealedConnectorCredentials,
} from "./oauth-broker-types.js";
import type {
  PaperclipCloudMcpOAuthRelayClient,
  PaperclipCloudMcpOAuthRelayConfig,
  PaperclipCloudMcpOAuthRelaySession,
  SealedMcpOAuthRelayCallback,
} from "./paperclip-cloud-mcp-oauth-relay.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { getRegisteredPluginWorkerManager } from "./plugin-worker-registry.js";
import { secretService } from "./secrets.js";
import { revokeGoogleAccessForRemovedInstanceDetailed } from "./tool-access/connections/google-pending-revocation.js";

const DEFAULT_BROKER_RPC_TIMEOUT_MS = 15_000;
const STATUS_RPC_TIMEOUT_MS = 10_000;

export { LEGACY_OAUTH_BROKER_ID };
export const PLUGIN_OAUTH_BROKER_ID_PREFIX = "plugin:";

export function pluginOAuthBrokerId(pluginKey: string): string {
  return `${PLUGIN_OAUTH_BROKER_ID_PREFIX}${pluginKey}`;
}

export function isPluginOAuthBrokerId(brokerId: string | null | undefined): boolean {
  return typeof brokerId === "string" && brokerId.startsWith(PLUGIN_OAUTH_BROKER_ID_PREFIX);
}

export function parsePinnedOAuthBrokerId(
  brokerId: string,
): { kind: "legacy" } | { kind: "plugin"; pluginKey: string } | null {
  if (brokerId === LEGACY_OAUTH_BROKER_ID) return { kind: "legacy" };
  if (brokerId.startsWith(PLUGIN_OAUTH_BROKER_ID_PREFIX)) {
    const pluginKey = brokerId.slice(PLUGIN_OAUTH_BROKER_ID_PREFIX.length);
    if (pluginKey.length > 0) return { kind: "plugin", pluginKey };
  }
  return null;
}

function isAuthorizedByManagedConfig(
  pluginKey: string,
  companyId: string | undefined,
  env: ManagedConfigEnv,
): boolean {
  if (!companyId) return false;
  try {
    return managedPluginEnabledCompanies(pluginKey, env).includes(companyId);
  } catch {
    return false;
  }
}

export interface ResolveOAuthBrokerOptions {
  companyId?: string;
  /**
   * When set, pins resolution to the exact broker that created the saved OAuth
   * state or grant (`"legacy"` or `"plugin:<pluginKey>"`). Fails closed with
   * `CONNECTOR_UNAVAILABLE` instead of silently switching brokers if the pinned
   * worker is stopped or unavailable.
   */
  pinnedBrokerId?: string | null;
  pluginWorkerManager?: PluginWorkerManager;
  /** Optional explicit fallback connector seam (used in unit tests). */
  legacyConnector?: PaperclipCloudConnector | null;
  /** Optional lazy fallback connector seam (used in unit tests). */
  getLegacyConnector?: () => PaperclipCloudConnector | null;
  /** Retained for test compatibility; env-based legacy fallback has been retired. */
  skipEnvLegacyFallback?: boolean;
  env?: ManagedConfigEnv;
  now?: () => number;
}

interface AuthorizedBrokerPlugin {
  id: string;
  pluginKey: string;
  managed: boolean;
  initialStatus: NormalizedBrokerStatus | null;
}

interface ConfirmedRemovalState {
  /** Monotonic generation incremented whenever the broker is observed active. */
  generation: number;
  /** The generation whose confirmed-removal cleanup finished cleanly, or null. */
  completedGeneration: number | null;
  /** Currently running cleanup task and the generation it was started for. */
  inFlight: { generation: number; promise: Promise<void> } | null;
}

const confirmedRemovalStates = new WeakMap<Db, Map<string, ConfirmedRemovalState>>();

function confirmedRemovalScopeKey(pluginKey: string, companyId?: string): string {
  const brokerId = pluginOAuthBrokerId(pluginKey);
  return `${brokerId}:${companyId ?? "*"}`;
}

function getConfirmedRemovalState(db: Db, scopeKey: string): ConfirmedRemovalState {
  let byScope = confirmedRemovalStates.get(db);
  if (!byScope) {
    byScope = new Map();
    confirmedRemovalStates.set(db, byScope);
  }
  let state = byScope.get(scopeKey);
  if (!state) {
    state = { generation: 0, completedGeneration: null, inFlight: null };
    byScope.set(scopeKey, state);
  }
  return state;
}

async function handleBrokerStatusObservation(
  db: Db,
  input: {
    pluginKey: string;
    companyId?: string;
    managed: boolean;
    status: NormalizedBrokerStatus;
  },
): Promise<void> {
  const { pluginKey, companyId, managed, status } = input;
  const scopeKey = confirmedRemovalScopeKey(pluginKey, companyId);

  if (status.status === "active") {
    const state = getConfirmedRemovalState(db, scopeKey);
    state.generation += 1;
    state.completedGeneration = null;
    return;
  }
  if (status.status !== "removed" || !status.confirmed) {
    return;
  }
  if (typeof db.transaction !== "function") {
    return;
  }
  if (!managed && !companyId) {
    return;
  }

  const state = getConfirmedRemovalState(db, scopeKey);
  const observedGeneration = state.generation;

  while (true) {
    if (state.generation !== observedGeneration) {
      // A newer "active" observation superseded this removal observation.
      return;
    }
    if (state.completedGeneration === observedGeneration) {
      return;
    }
    const existing = state.inFlight;
    if (existing) {
      await existing.promise;
      if (existing.generation === observedGeneration) {
        return;
      }
      continue;
    }
    break;
  }

  const brokerId = pluginOAuthBrokerId(pluginKey);
  const scope = {
    ...(companyId ? { companyId } : {}),
    brokerIds: managed
      ? ([brokerId, LEGACY_OAUTH_BROKER_ID] as const)
      : ([brokerId] as const),
  };

  const entry = {
    generation: observedGeneration,
    promise: Promise.resolve(),
  };
  state.inFlight = entry;
  const work = (async () => {
    try {
      const result = await revokeGoogleAccessForRemovedInstanceDetailed(
        db,
        (secretId, expectedVersion) => secretService(db).remove(secretId, { expectedVersion }),
        scope,
      );
      if (result.failedSecretDeletions > 0) {
        logger.warn(
          {
            pluginKey,
            ...(companyId ? { companyId } : {}),
            failedSecretDeletions: result.failedSecretDeletions,
          },
          "Some Google refresh token secrets could not be deleted after OAuth broker plugin confirmed removal; will retry",
        );
        return;
      }
      if (state.generation === observedGeneration) {
        state.completedGeneration = observedGeneration;
      }
    } catch (error) {
      logger.warn(
        {
          pluginKey,
          ...(companyId ? { companyId } : {}),
          errorName: error instanceof Error ? error.name : typeof error,
        },
        "Could not queue ending Google access after OAuth broker plugin confirmed instance removal",
      );
    } finally {
      if (state.inFlight === entry) {
        state.inFlight = null;
      }
    }
  })();
  entry.promise = work;
  await work;
}

async function authorizePluginForCompany(
  db: Db,
  plugin: {
    id: string;
    pluginKey: string;
    manifestJson: { capabilities?: unknown } | null;
  },
  companyId: string | undefined,
  env: ManagedConfigEnv,
): Promise<{ authorized: boolean; managed: boolean }> {
  const capabilities = plugin.manifestJson?.capabilities;
  if (!Array.isArray(capabilities) || !capabilities.includes("oauth.broker.provide")) {
    return { authorized: false, managed: false };
  }
  if (!companyId) return { authorized: false, managed: false };

  const [companySetting] = await db
    .select({ enabled: pluginCompanySettings.enabled })
    .from(pluginCompanySettings)
    .where(
      and(
        eq(pluginCompanySettings.pluginId, plugin.id),
        eq(pluginCompanySettings.companyId, companyId),
      ),
    )
    .limit(1);
  if (companySetting && companySetting.enabled === false) {
    return { authorized: false, managed: false };
  }

  if (isAuthorizedByManagedConfig(plugin.pluginKey, companyId, env)) {
    return { authorized: true, managed: true };
  }
  const [configRow] = await db
    .select({ id: pluginConfig.id })
    .from(pluginConfig)
    .where(and(eq(pluginConfig.pluginId, plugin.id), eq(pluginConfig.companyId, companyId)))
    .limit(1);
  return { authorized: Boolean(configRow), managed: false };
}

function workerSupportsBrokerStatus(workerManager: PluginWorkerManager, pluginId: string): boolean {
  const handle = workerManager.getWorker(pluginId);
  return !(
    handle
    && Array.isArray(handle.supportedMethods)
    && handle.supportedMethods.length > 0
    && !handle.supportedMethods.includes("getOAuthBrokerStatus")
  );
}

async function findAuthorizedOAuthBrokerPlugin(
  db: Db,
  workerManager: PluginWorkerManager,
  companyId: string | undefined,
  env: ManagedConfigEnv,
): Promise<AuthorizedBrokerPlugin | null> {
  const readyPlugins = await db
    .select({
      id: plugins.id,
      pluginKey: plugins.pluginKey,
      manifestJson: plugins.manifestJson,
    })
    .from(plugins)
    .where(eq(plugins.status, "ready"))
    .orderBy(asc(plugins.installOrder), asc(plugins.installedAt), asc(plugins.id));

  for (const plugin of readyPlugins) {
    const auth = await authorizePluginForCompany(db, plugin, companyId, env);
    if (!auth.authorized) continue;

    if (!workerManager.isRunning(plugin.id)) {
      // Do not silently skip a stopped/restarting authorized broker plugin and
      // switch callers to another plugin or the legacy connector.
      return { id: plugin.id, pluginKey: plugin.pluginKey, managed: auth.managed, initialStatus: null };
    }
    if (!workerSupportsBrokerStatus(workerManager, plugin.id)) continue;

    // Probe broker status so a bundled plugin that has not yet been provisioned
    // with worker env credentials falls back cleanly to the legacy connector.
    try {
      const rawStatus = await workerManager.call(
        plugin.id,
        "getOAuthBrokerStatus",
        companyId ? { companyId } : {},
        STATUS_RPC_TIMEOUT_MS,
      );
      const status = normalizeStatusResult(rawStatus);
      await handleBrokerStatusObservation(db, {
        pluginKey: plugin.pluginKey,
        companyId,
        managed: auth.managed,
        status,
      });
      if (!status.configured) continue;
      return { id: plugin.id, pluginKey: plugin.pluginKey, managed: auth.managed, initialStatus: status };
    } catch (error) {
      if (error instanceof JsonRpcCallError && error.code === PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED) {
        continue;
      }
      // Configured/authorized plugin failed transiently at runtime; surface its
      // availability through the adapter rather than silently switching brokers.
      return { id: plugin.id, pluginKey: plugin.pluginKey, managed: auth.managed, initialStatus: null };
    }
  }

  return null;
}

async function resolvePinnedPluginBroker(
  db: Db,
  workerManager: PluginWorkerManager | undefined,
  pluginKey: string,
  companyId: string | undefined,
  env: ManagedConfigEnv,
): Promise<AuthorizedBrokerPlugin> {
  if (!workerManager) {
    throw new PaperclipCloudConnectorError(
      `Pinned OAuth broker plugin "${pluginKey}" is unavailable`,
      "CONNECTOR_UNAVAILABLE",
    );
  }
  const readyPlugins = await db
    .select({
      id: plugins.id,
      pluginKey: plugins.pluginKey,
      manifestJson: plugins.manifestJson,
    })
    .from(plugins)
    .where(eq(plugins.status, "ready"))
    .orderBy(asc(plugins.installOrder), asc(plugins.installedAt), asc(plugins.id));

  const plugin = readyPlugins.find((candidate) => candidate.pluginKey === pluginKey);
  const auth = plugin ? await authorizePluginForCompany(db, plugin, companyId, env) : { authorized: false, managed: false };
  if (!plugin || !auth.authorized) {
    throw new PaperclipCloudConnectorError(
      `Pinned OAuth broker plugin "${pluginKey}" is unavailable`,
      "CONNECTOR_UNAVAILABLE",
    );
  }
  if (!workerManager.isRunning(plugin.id) || !workerSupportsBrokerStatus(workerManager, plugin.id)) {
    throw new PaperclipCloudConnectorError(
      `Pinned OAuth broker plugin "${pluginKey}" is unavailable`,
      "CONNECTOR_UNAVAILABLE",
    );
  }
  try {
    const rawStatus = await workerManager.call(
      plugin.id,
      "getOAuthBrokerStatus",
      companyId ? { companyId } : {},
      STATUS_RPC_TIMEOUT_MS,
    );
    const status = normalizeStatusResult(rawStatus);
    await handleBrokerStatusObservation(db, {
      pluginKey: plugin.pluginKey,
      companyId,
      managed: auth.managed,
      status,
    });
    if (!status.configured) {
      throw new PaperclipCloudConnectorError(
        `Pinned OAuth broker plugin "${pluginKey}" is not configured`,
        "CONNECTOR_UNAVAILABLE",
      );
    }
    return { id: plugin.id, pluginKey: plugin.pluginKey, managed: auth.managed, initialStatus: status };
  } catch (error) {
    if (error instanceof PaperclipCloudConnectorError) throw error;
    if (error instanceof JsonRpcCallError && error.code === PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED) {
      throw new PaperclipCloudConnectorError(
        `Pinned OAuth broker plugin "${pluginKey}" is unavailable`,
        "CONNECTOR_UNAVAILABLE",
      );
    }
    return { id: plugin.id, pluginKey: plugin.pluginKey, managed: auth.managed, initialStatus: null };
  }
}

function createPluginOAuthBrokerAdapter(input: {
  db: Db;
  pluginId: string;
  pluginKey: string;
  managed: boolean;
  companyId?: string;
  workerManager: PluginWorkerManager;
  initialStatus: NormalizedBrokerStatus | null;
  explicitLegacyConnector?: PaperclipCloudConnector | null;
}): PaperclipCloudConnector {
  const { db, pluginId, pluginKey, managed, companyId, workerManager, explicitLegacyConnector } = input;
  let lastStatus: NormalizedBrokerStatus | null = input.initialStatus;

  async function callWorker<M extends Parameters<PluginWorkerManager["call"]>[1]>(
    method: M,
    params: Parameters<PluginWorkerManager["call"]>[2],
    timeoutMs: number,
  ): Promise<unknown> {
    if (!workerManager.isRunning(pluginId)) {
      throw new PaperclipCloudConnectorError("OAuth broker plugin is unavailable", "CONNECTOR_UNAVAILABLE");
    }
    return workerManager.call(pluginId, method, params, timeoutMs);
  }

  async function readLiveStatus(targetCompanyId?: string): Promise<NormalizedBrokerStatus> {
    try {
      const effectiveCompanyId = targetCompanyId ?? companyId;
      const raw = await callWorker(
        "getOAuthBrokerStatus",
        effectiveCompanyId ? { companyId: effectiveCompanyId } : {},
        STATUS_RPC_TIMEOUT_MS,
      );
      const normalized = normalizeStatusResult(raw);
      lastStatus = normalized;
      await handleBrokerStatusObservation(db, {
        pluginKey,
        companyId: effectiveCompanyId,
        managed,
        status: normalized,
      });
      return normalized;
    } catch (error) {
      throw mapWorkerRpcError(error);
    }
  }

  async function requireStatusLoaded(): Promise<NormalizedBrokerStatus> {
    const status = lastStatus ?? (await readLiveStatus());
    if (!status.configured) {
      throw new PaperclipCloudConnectorError("OAuth broker plugin is not configured", "CONNECTOR_UNAVAILABLE");
    }
    return status;
  }

  const mcpOAuthRelay: PaperclipCloudMcpOAuthRelayClient = {
    async getConfig(): Promise<PaperclipCloudMcpOAuthRelayConfig | null> {
      try {
        return (await readLiveStatus()).mcpOAuthRelay;
      } catch {
        return lastStatus?.mcpOAuthRelay ?? null;
      }
    },
    async startSession(values): Promise<PaperclipCloudMcpOAuthRelaySession> {
      try {
        const status = await requireStatusLoaded();
        const raw = (await callWorker(
          "startMcpOAuthRelaySession",
          {
            subject: values.subject,
            companyId: values.companyId,
            returnUri: values.returnUri,
            returnState: values.returnState,
          },
          DEFAULT_BROKER_RPC_TIMEOUT_MS,
        )) as OAuthBrokerStartMcpOAuthRelaySessionResult;
        return normalizeMcpRelaySessionResult(raw, {
          brokerOrigin: status.brokerOrigin,
          expectedCallbackUrl: status.mcpOAuthRelay?.callbackUrl ?? null,
        });
      } catch (error) {
        throw mapWorkerRpcError(error);
      }
    },
    async claim(values): Promise<SealedMcpOAuthRelayCallback> {
      try {
        const status = await requireStatusLoaded();
        const raw = (await callWorker(
          "claimBrokerCredentials",
          {
            subject: values.subject,
            companyId: values.companyId,
            profile: "mcp.oauth_relay",
            claimId: values.claimId,
            redemptionId: values.redemptionId,
          },
          DEFAULT_BROKER_RPC_TIMEOUT_MS,
        )) as OAuthBrokerClaimCredentialsResult;
        return normalizeMcpRelayCallbackPayload(raw, {
          subject: values.subject,
          companyId: values.companyId,
          brokerOrigin: status.brokerOrigin,
          expectedCallbackUrl: status.mcpOAuthRelay?.callbackUrl ?? null,
          instanceIdentity: status.instanceIdentity,
        });
      } catch (error) {
        throw mapWorkerRpcError(error);
      }
    },
  };

  return {
    brokerId: pluginOAuthBrokerId(pluginKey),
    ...(lastStatus?.instanceIdentity
      ? { instanceIdentity: () => lastStatus!.instanceIdentity! }
      : explicitLegacyConnector?.instanceIdentity
        ? { instanceIdentity: () => explicitLegacyConnector.instanceIdentity!() }
        : {}),
    async readCapabilities(): Promise<{ profiles: PaperclipCloudConnectorProfileId[]; confirmed: boolean }> {
      try {
        const status = await readLiveStatus();
        const confirmed = status.configured && status.status === "active" && !status.transientFailure && status.confirmed;
        return { profiles: status.capabilities, confirmed };
      } catch {
        return { profiles: lastStatus?.capabilities ?? [], confirmed: false };
      }
    },
    async getCapabilities(): Promise<PaperclipCloudConnectorProfileId[]> {
      try {
        return (await readLiveStatus()).capabilities;
      } catch {
        return lastStatus?.capabilities ?? [];
      }
    },
    async getInstanceStatus(): Promise<"active" | "suspended" | "removed"> {
      const status = await readLiveStatus();
      if (status.status === "active" || status.status === "suspended" || status.status === "removed") {
        return status.status;
      }
      throw new PaperclipCloudConnectorError("OAuth broker is unavailable", "CONNECTOR_UNAVAILABLE");
    },
    async getConfirmedInstanceStatus(): Promise<"active" | "suspended" | "removed" | "unknown_instance"> {
      const status = await readLiveStatus();
      if (status.status === "removed" && !status.confirmed) return "unknown_instance";
      if (status.status === "active" || status.status === "suspended" || status.status === "removed") {
        return status.status;
      }
      throw new PaperclipCloudConnectorError("OAuth broker is unavailable", "CONNECTOR_UNAVAILABLE");
    },
    async getSlackManagerAppId(): Promise<string | null> {
      try {
        const status = await readLiveStatus();
        return status.status === "active" && status.capabilities.includes("slack.manager")
          ? status.slackManagerAppId
          : null;
      } catch {
        return null;
      }
    },
    mcpOAuthRelay,
    async startAuthorization(values) {
      const profile = values.profile ?? "gmail.draft";
      try {
        const status = await requireStatusLoaded();
        if (!status.capabilities.includes(profile)) {
          throw new PaperclipCloudConnectorError(
            `OAuth broker plugin does not advertise profile "${profile}"`,
            "CONNECTOR_REQUEST_FAILED",
            403,
            undefined,
            "PROFILE_NOT_AVAILABLE",
          );
        }
        const raw = (await callWorker(
          "startBrokerAuthorization",
          {
            subject: values.subject,
            companyId: values.companyId,
            profile,
            ...(values.scopes ? { scopes: values.scopes } : {}),
            returnUri: values.returnUri,
            returnState: values.returnState,
          },
          DEFAULT_BROKER_RPC_TIMEOUT_MS,
        )) as OAuthBrokerStartAuthorizationResult;
        return normalizeStartAuthorizationResult(raw, profile, {
          brokerOrigin: status.brokerOrigin,
          brokerBaseUrl: status.brokerBaseUrl,
        });
      } catch (error) {
        throw mapWorkerRpcError(error);
      }
    },
    async claim(values): Promise<SealedConnectorCredentials> {
      const profile = values.profile ?? "gmail.draft";
      try {
        const status = await requireStatusLoaded();
        const raw = (await callWorker(
          "claimBrokerCredentials",
          {
            subject: values.subject,
            companyId: values.companyId,
            profile,
            ...(values.scopes ? { scopes: values.scopes } : {}),
            claimId: values.claimId,
            redemptionId: values.redemptionId,
          },
          DEFAULT_BROKER_RPC_TIMEOUT_MS,
        )) as OAuthBrokerClaimCredentialsResult;
        return normalizeCredentialsPayload(raw, {
          subject: values.subject,
          companyId: values.companyId,
          profile,
          instanceIdentity: status.instanceIdentity,
        });
      } catch (error) {
        throw mapWorkerRpcError(error);
      }
    },
    async refresh(values): Promise<SealedConnectorCredentials> {
      const profile = values.profile ?? "gmail.draft";
      try {
        const status = await requireStatusLoaded();
        const raw = (await callWorker(
          "refreshBrokerCredentials",
          {
            subject: values.subject,
            companyId: values.companyId,
            profile,
            refreshToken: values.refreshToken,
          },
          DEFAULT_BROKER_RPC_TIMEOUT_MS,
        )) as OAuthBrokerCredentialsPayload;
        return normalizeCredentialsPayload(raw, {
          subject: values.subject,
          companyId: values.companyId,
          profile,
          instanceIdentity: status.instanceIdentity,
        });
      } catch (error) {
        throw mapWorkerRpcError(error);
      }
    },
    async revoke(values): Promise<{ outcome?: PaperclipCloudGrantRevocationOutcome }> {
      const profile = values.profile ?? "gmail.draft";
      const rpcTimeoutMs = values.timeoutMs !== undefined && values.timeoutMs > 0
        ? Math.max(values.timeoutMs + 1_000, 1_000)
        : DEFAULT_BROKER_RPC_TIMEOUT_MS;
      try {
        const raw = await callWorker(
          "revokeBrokerToken",
          {
            subject: values.subject,
            companyId: values.companyId,
            profile,
            token: values.token,
            ...(values.timeoutMs !== undefined ? { timeoutMs: values.timeoutMs } : {}),
          },
          rpcTimeoutMs,
        );
        const outcome = isSafeRecord(raw) ? raw.outcome : undefined;
        return typeof outcome === "string"
          && (PAPERCLIP_CLOUD_GRANT_REVOCATION_OUTCOMES as readonly string[]).includes(outcome)
          ? { outcome: outcome as PaperclipCloudGrantRevocationOutcome }
          : {};
      } catch (error) {
        throw mapWorkerRpcError(error);
      }
    },
    // Never forward plugin-minted GitHub access tokens to a legacy webhook-binding
    // endpoint. Webhook broker RPCs run through `webhooks.broker.provide`.
    setWebhookBinding: async () => {
      throw new PaperclipCloudConnectorError(
        "OAuth broker plugin does not support legacy webhook binding",
        "CONNECTOR_UNAVAILABLE",
      );
    },
  };
}

function explicitFallbackConnector(options: ResolveOAuthBrokerOptions): PaperclipCloudConnector | null {
  if (options.legacyConnector !== undefined) return options.legacyConnector;
  if (options.getLegacyConnector) return options.getLegacyConnector();
  return null;
}

function createLazyFallbackConnectorGetter(options: ResolveOAuthBrokerOptions): () => PaperclipCloudConnector | null {
  let resolved = false;
  let cached: PaperclipCloudConnector | null = null;
  return () => {
    if (resolved) return cached;
    cached = explicitFallbackConnector(options);
    resolved = true;
    return cached;
  };
}

/**
 * Resolves the active OAuth broker connector for a company:
 * - When `pinnedBrokerId` is set, resolves ONLY that originating broker and
 *   throws `CONNECTOR_UNAVAILABLE` if it is stopped/disabled/missing.
 * - Otherwise selects an authorized `oauth.broker.provide` plugin (or returns
 *   `null` when no authorized plugin is installed/configured).
 */
export async function resolveOAuthBrokerConnector(
  db: Db,
  options: ResolveOAuthBrokerOptions = {},
): Promise<PaperclipCloudConnector | null> {
  const env = options.env ?? process.env;
  const workerManager = options.pluginWorkerManager ?? getRegisteredPluginWorkerManager(db);
  const getLegacyConnector = createLazyFallbackConnectorGetter(options);

  if (options.pinnedBrokerId) {
    const pinned = parsePinnedOAuthBrokerId(options.pinnedBrokerId);
    if (!pinned) {
      throw new PaperclipCloudConnectorError("OAuth broker binding is invalid", "CONNECTOR_BINDING_MISMATCH");
    }
    if (pinned.kind === "legacy") {
      const legacy = getLegacyConnector();
      if (!legacy) {
        throw new PaperclipCloudConnectorError("Pinned legacy OAuth broker is unavailable", "CONNECTOR_UNAVAILABLE");
      }
      return legacy;
    }
    const authorized = await resolvePinnedPluginBroker(
      db,
      workerManager,
      pinned.pluginKey,
      options.companyId,
      env,
    );
    return createPluginOAuthBrokerAdapter({
      db,
      pluginId: authorized.id,
      pluginKey: authorized.pluginKey,
      managed: authorized.managed,
      companyId: options.companyId,
      workerManager: workerManager!,
      initialStatus: authorized.initialStatus,
      explicitLegacyConnector: options.legacyConnector,
    });
  }

  if (workerManager) {
    const authorized = await findAuthorizedOAuthBrokerPlugin(db, workerManager, options.companyId, env);
    if (authorized) {
      return createPluginOAuthBrokerAdapter({
        db,
        pluginId: authorized.id,
        pluginKey: authorized.pluginKey,
        managed: authorized.managed,
        companyId: options.companyId,
        workerManager,
        initialStatus: authorized.initialStatus,
        explicitLegacyConnector: options.legacyConnector,
      });
    }
  }
  return getLegacyConnector();
}

export interface ResolvedOAuthBrokerAvailability {
  profiles: PaperclipCloudConnectorProfileId[];
  source: "plugin" | "legacy" | "none";
}

/**
 * Resolves advertised OAuth broker profiles and their broker source for a
 * company using an authorized `oauth.broker.provide` plugin when active.
 */
export async function resolveOAuthBrokerAvailability(
  db: Db,
  options: Omit<ResolveOAuthBrokerOptions, "legacyConnector" | "getLegacyConnector"> & {
    explicitConnector?: PaperclipCloudConnector | null;
  } = {},
): Promise<ResolvedOAuthBrokerAvailability> {
  if (options.explicitConnector !== undefined) {
    if (!options.explicitConnector) {
      return { profiles: [], source: "none" };
    }
    const profiles = await options.explicitConnector.getCapabilities();
    return {
      profiles,
      source: isPluginOAuthBrokerId(options.explicitConnector.brokerId) ? "plugin" : "legacy",
    };
  }
  const env = options.env ?? process.env;
  const workerManager = options.pluginWorkerManager ?? getRegisteredPluginWorkerManager(db);
  if (workerManager) {
    const authorized = await findAuthorizedOAuthBrokerPlugin(db, workerManager, options.companyId, env);
    if (authorized) {
      return {
        profiles: authorized.initialStatus?.capabilities ?? [],
        source: "plugin",
      };
    }
  }
  return { profiles: [], source: "none" };
}

/**
 * Resolves advertised OAuth broker profiles for a company using an authorized
 * `oauth.broker.provide` plugin when active.
 */
export async function resolveOAuthBrokerCapabilities(
  db: Db,
  options: Omit<ResolveOAuthBrokerOptions, "legacyConnector" | "getLegacyConnector"> & {
    explicitConnector?: PaperclipCloudConnector | null;
  } = {},
): Promise<PaperclipCloudConnectorProfileId[]> {
  return (await resolveOAuthBrokerAvailability(db, options)).profiles;
}

/**
 * Resolves MCP OAuth callback relay configuration for a company using an
 * authorized `oauth.broker.provide` plugin when active.
 */
export async function resolveOAuthBrokerMcpRelayConfig(
  db: Db,
  options: Omit<ResolveOAuthBrokerOptions, "legacyConnector" | "getLegacyConnector"> & {
    explicitConnector?: PaperclipCloudConnector | null;
  } = {},
): Promise<PaperclipCloudMcpOAuthRelayConfig | null> {
  if (options.explicitConnector !== undefined) {
    return (await options.explicitConnector?.mcpOAuthRelay?.getConfig()) ?? null;
  }
  const env = options.env ?? process.env;
  const workerManager = options.pluginWorkerManager ?? getRegisteredPluginWorkerManager(db);
  if (workerManager) {
    const authorized = await findAuthorizedOAuthBrokerPlugin(db, workerManager, options.companyId, env);
    if (authorized) {
      return authorized.initialStatus?.mcpOAuthRelay ?? null;
    }
  }
  return null;
}
