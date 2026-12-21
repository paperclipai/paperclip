import { dispatchPhotonCloudEvent } from "./chat-channels/imessage-photon/external-runtime.js";
import { parseSlackFormOperation } from "./chat-channels/slack/cloud-forms.js";
import { acknowledgeSlackFormDeliveries } from "./chat-channels/slack/form-normal-ack.js";
import { reconcileRegisteredSlackFormWork } from "./chat-channels/slack/form-owner.js";
import { SlackCloudReceiptError } from "./chat-channels/slack/cloud-event.js";
import { reconcilePendingSlackCloudEnrollments } from "./chat-channels/slack/cloud-enrollment.js";
import { notifyExternalObjectRefresh } from "./external-object-refresh-notifications.js";
import { notifyGitHubCredentialChange } from "./github-connection-notifications.js";
import { notifyToolConnectionHealth } from "./tool-connection-health-notifications.js";
import { withIgnoredAssignedMcpBackgroundRefreshInvalidation } from "./assigned-mcp-invalidation-guard.js";
import { githubGrantAccessUnchanged } from "./tool-approval-target.js";
import { dispatchGitHubBotCloudEvent } from "./chat-github-cloud-ingress.js";
import { dispatchSlackCloudEvent } from "./chat-channels/slack/cloud-ingress.js";
import { chatEndpoints } from "@paperclipai/db";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  connectionEventDeliveries,
  connectionGrants,
  externalObjects,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import { and, eq, ne, sql } from "drizzle-orm";
import {
  logActivity,
  publishActivity,
  type ActivityPublication,
} from "./activity-log.js";
import {
  createPaperclipCloudConnector,
  PaperclipCloudConnectorError,
  paperclipCloudConnectorConfigFromEnv,
  type PaperclipCloudConnector,
} from "./paperclip-cloud-connector.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import { getRegisteredPluginWorkerManager } from "./plugin-worker-registry.js";
import {
  createWebhookBrokerConnectorFromPlugin,
  hasRegisteredWebhookBrokerManager,
  listCompanyScopedWebhookBrokerPlugins,
  listManagedWebhookBrokerPlugins,
  type WebhookBrokerConnector,
} from "./webhook-broker-plugin.js";
import {
  companyAllowedInScope,
  connectionEventLeaseBackoffMs,
  createDrainRetryState,
  createEventWakeNegotiator,
  extractScopedEventCompanyId,
  githubConnectionEventBindings,
  githubSnapshotUpdate,
  normalizeLeasedPayload,
  recordDrainLeaseFailure,
  recordDrainLeaseSuccess,
  resolveDrainConsumerIdentity,
  resolveManagedPluginsScopes,
  scopeFilterKey,
  singleScopedCompanyId,
  type DrainConsumerSnapshot,
  type DrainRetryState,
  type DrainTarget,
  type EventBrokerConnector,
  type GitHubBinding,
  type LeasedEvent,
  type NegotiationPass,
} from "./github-connection-events-drains.js";
import { issueThreadInteractionService } from "./issue-thread-interactions.js";
import { logger } from "../middleware/logger.js";

export {
  connectionEventLeaseBackoffMs,
  extractScopedEventCompanyId,
  githubConnectionEventBindings,
};

export type GitHubConnectionEventPollResult = {
  leased: number;
  processed: number;
  duplicate: number;
  ignored: number;
  failed: number;
};

export function githubConnectionEventService(
  db: Db,
  options: {
    connector?: PaperclipCloudConnector;
    pluginWorkerManager?: PluginWorkerManager;
    env?: NodeJS.ProcessEnv;
    now?: () => Date;
    random?: () => number;
    wakeup?: NonNullable<Parameters<typeof issueThreadInteractionService>[1]>["wakeup"];
  } = {},
) {
  const now = options.now ?? (() => new Date());
  const random = options.random ?? Math.random;
  let nextEnrollmentAt: number | null = null;
  let nextEnrollmentDiagnosticAt = 0;
  const slackDiagnostics = new Map<string, number>();
  const activeManagedConnectors = new Map<string, {
    pluginId: string;
    pluginKey: string;
    processToken: symbol | null;
    workerManager: PluginWorkerManager;
    connector: WebhookBrokerConnector;
  }>();
  const activeCompanyConnectors = new Map<string, {
    pluginId: string;
    processToken: symbol | null;
    workerManager: PluginWorkerManager;
    connector: WebhookBrokerConnector;
  }>();
  let configuredConnector: {
    config: NonNullable<ReturnType<typeof paperclipCloudConnectorConfigFromEnv>>;
    connector: PaperclipCloudConnector;
  } | undefined;
  function currentLegacyConnector(): PaperclipCloudConnector | null {
    // Enrollment and identity replacement can happen after this owner starts.
    // Read only on an admitted pass; preserve negotiated delivery while unchanged.
    const config = paperclipCloudConnectorConfigFromEnv(options.env);
    if (!config) { configuredConnector = undefined; return null; }
    if (!configuredConnector || !isDeepStrictEqual(configuredConnector.config, config)) {
      configuredConnector = { config, connector: createPaperclipCloudConnector({ config }) };
    }
    return configuredConnector.connector;
  }
  function currentConnector(): EventBrokerConnector | null {
    if (options.connector) return options.connector;
    for (const entry of activeManagedConnectors.values()) {
      if (entry.workerManager.isRunning(entry.pluginId)) {
        return entry.connector;
      }
    }
    return currentLegacyConnector();
  }
  async function resolveManagedPluginConnectors() {
    const managedPlugins = await listManagedWebhookBrokerPlugins(db, {
      method: "leaseBrokerEvents",
      workerManager: options.pluginWorkerManager,
      env: options.env,
    });
    const activeIds = new Set(managedPlugins.map((plugin) => plugin.pluginId));
    for (const pluginId of activeManagedConnectors.keys()) {
      if (!activeIds.has(pluginId)) activeManagedConnectors.delete(pluginId);
    }
    const ordered: Array<{
      pluginId: string;
      pluginKey: string;
      processToken: symbol | null;
      workerManager: PluginWorkerManager;
      connector: WebhookBrokerConnector;
    }> = [];
    for (const plugin of managedPlugins) {
      const cached = activeManagedConnectors.get(plugin.pluginId);
      if (cached && cached.processToken === plugin.processToken) {
        ordered.push(cached);
        continue;
      }
      const entry = {
        pluginId: plugin.pluginId,
        pluginKey: plugin.pluginKey,
        processToken: plugin.processToken,
        workerManager: plugin.workerManager,
        connector: createWebhookBrokerConnectorFromPlugin(plugin, {
          env: options.env,
          now,
        }),
      };
      activeManagedConnectors.set(plugin.pluginId, entry);
      ordered.push(entry);
    }
    return ordered;
  }
  async function resolveCompanyConnectors() {
    if (options.connector || !hasRegisteredWebhookBrokerManager(db, options.pluginWorkerManager)) {
      activeCompanyConnectors.clear();
      return [];
    }
    const discovered = await listCompanyScopedWebhookBrokerPlugins(db, {
      method: "leaseBrokerEvents",
      workerManager: options.pluginWorkerManager,
      env: options.env,
    });
    const activeIds = new Set(discovered.map((entry) => entry.companyId));
    for (const companyId of activeCompanyConnectors.keys()) if (!activeIds.has(companyId)) activeCompanyConnectors.delete(companyId);
    const workerManager = options.pluginWorkerManager ?? getRegisteredPluginWorkerManager(db);
    return discovered.map(({ companyId, plugin }) => {
      const cached = activeCompanyConnectors.get(companyId);
      if (cached && cached.pluginId === plugin.pluginId && cached.processToken === plugin.processToken) {
        return { companyId, connector: cached.connector };
      }
      const connector = createWebhookBrokerConnectorFromPlugin(plugin, {
        env: options.env,
        now,
      });
      if (workerManager) {
        activeCompanyConnectors.set(companyId, {
          pluginId: plugin.pluginId,
          processToken: plugin.processToken,
          workerManager,
          connector,
        });
      }
      return { companyId, connector };
    });
  }
  async function resolveDrainPlan(): Promise<{ primary: DrainTarget | null; secondary: DrainTarget[] }> {
    if (options.connector) {
      return {
        primary: { key: "global", connector: options.connector, scope: { mode: "all" }, isPrimary: true },
        secondary: [],
      };
    }
    const managedConnectors = await resolveManagedPluginConnectors();
    const companyConnectors = await resolveCompanyConnectors();
    const thirdPartyCompanyIds = new Set(companyConnectors.map((entry) => entry.companyId));
    const secondary: DrainTarget[] = companyConnectors.map(({ companyId, connector }) => ({
      key: `company:${companyId}:${connector.pluginId}`,
      connector,
      scope: { mode: "only", companyIds: new Set([companyId]) },
      isPrimary: false,
      pluginId: connector.pluginId,
    }));
    const legacy = currentLegacyConnector();
    if (managedConnectors.length > 0) {
      const { managedScopes, legacyFallbackScope } = await resolveManagedPluginsScopes(
        db,
        managedConnectors,
        thirdPartyCompanyIds,
        options.env ?? process.env,
      );
      const scopeByPluginId = new Map(managedScopes.map((entry) => [entry.pluginId, entry.scope]));
      const [primaryManaged, ...otherManaged] = managedConnectors;
      const otherManagedDrains: DrainTarget[] = [];
      for (const entry of otherManaged) {
        const scope = scopeByPluginId.get(entry.pluginId);
        if (!scope || (scope.mode === "only" && scope.companyIds.size === 0)) continue;
        otherManagedDrains.push({
          key: `managed:${entry.pluginId}`,
          connector: entry.connector,
          scope,
          isPrimary: false,
          pluginId: entry.pluginId,
        });
      }
      if (otherManagedDrains.length > 0) {
        secondary.unshift(...otherManagedDrains);
      }
      if (legacy && legacyFallbackScope) {
        secondary.unshift({
          key: "legacy-fallback",
          connector: legacy,
          scope: legacyFallbackScope,
          isPrimary: false,
        });
      }
      return {
        primary: {
          key: "global",
          connector: primaryManaged!.connector,
          scope: scopeByPluginId.get(primaryManaged!.pluginId) ?? { mode: "all" },
          isPrimary: true,
          pluginId: primaryManaged!.pluginId,
        },
        secondary,
      };
    }
    if (legacy) {
      return {
        primary: {
          key: "global",
          connector: legacy,
          scope: thirdPartyCompanyIds.size > 0
            ? { mode: "exclude", companyIds: thirdPartyCompanyIds }
            : { mode: "all" },
          isPrimary: true,
        },
        secondary,
      };
    }
    return { primary: null, secondary };
  }

  const forcePolling = (options.env ?? process.env).PAPERCLIP_GITHUB_EVENT_POLLING === "1";
  const primaryRetryState = createDrainRetryState();
  const secondaryRetryStates = new Map<string, DrainRetryState>();
  let nextSetupPollAt = 0;
  let inFlight: Promise<GitHubConnectionEventPollResult> | null = null;

  function retryStateFor(drain: DrainTarget): DrainRetryState {
    if (drain.isPrimary) return primaryRetryState;
    let state = secondaryRetryStates.get(drain.key);
    if (!state) {
      state = createDrainRetryState();
      secondaryRetryStates.set(drain.key, state);
    }
    return state;
  }
  function earliestDrainPollAt(): number {
    let earliest = primaryRetryState.nextPollAt;
    for (const state of secondaryRetryStates.values()) {
      earliest = Math.min(earliest, state.nextPollAt);
    }
    return earliest;
  }

  const negotiator = createEventWakeNegotiator({
    forcePolling,
    isPluginCapable: () => !options.connector && hasRegisteredWebhookBrokerManager(db, options.pluginWorkerManager),
    explicitConnector: options.connector,
    currentConnector,
    currentLegacyConnector,
    getCachedCompanyConnector: (companyId) => {
      const cached = activeCompanyConnectors.get(companyId);
      return cached && cached.workerManager.isRunning(cached.pluginId) ? cached.connector : null;
    },
  });

  async function activeBindings() {
    const rows = await db.select({ grant: connectionGrants, connection: toolConnections })
      .from(connectionGrants)
      .innerJoin(toolConnections, and(
        eq(toolConnections.id, connectionGrants.connectionId),
        eq(toolConnections.companyId, connectionGrants.companyId),
      ))
      .where(and(
        sql`${toolConnections.config}->>'sourceTemplateKey' = 'github'`,
        sql`${toolConnections.config}->'oauth'->>'connectorProfile' = 'github.code'`,
        eq(connectionGrants.status, "active"),
        eq(toolConnections.status, "active"),
        eq(toolConnections.enabled, true),
        sql`exists (select 1 from companies where id = ${connectionGrants.companyId} and status <> 'archived')`,
      ));
    return githubConnectionEventBindings(rows);
  }

  async function applyPullRequestEvent(database: Db, companyId: string, event: LeasedEvent, effects: Array<(committedDb: Db) => Promise<void>>) {
    const snapshot = githubSnapshotUpdate(event.payload);
    if (!snapshot) return;
    const appliedAt = now();
    await notifyExternalObjectRefresh(database, companyId, { providerKey: "github", objectType: "pull_request",
      externalId: snapshot.externalId, ignoreExternalIdCase: true });
    await database.update(externalObjects).set({
      statusKey: snapshot.statusKey,
      statusLabel: snapshot.statusLabel,
      statusCategory: snapshot.statusCategory,
      statusTone: snapshot.statusTone,
      statusIconKey: snapshot.statusIconKey,
      isTerminal: snapshot.merged || snapshot.state === "closed",
      data: sql`${externalObjects.data} || ${JSON.stringify(snapshot.data)}::jsonb`,
      remoteVersion: snapshot.remoteVersion,
      lastResolvedAt: appliedAt,
      lastChangedAt: appliedAt,
      nextRefreshAt: appliedAt,
      refreshStartedAt: null,
      refreshToken: null,
      updatedAt: appliedAt,
    }).where(and(
      eq(externalObjects.companyId, companyId),
      eq(externalObjects.providerKey, "github"),
      eq(externalObjects.objectType, "pull_request"),
      sql`lower(${externalObjects.externalId}) = lower(${snapshot.externalId})`,
    ));
    if (snapshot.merged && event.action === "closed") {
      await issueThreadInteractionService(database, { wakeup: options.wakeup })
        .sweepMergedPullRequestConfirmations([{
          companyId,
          owner: snapshot.owner,
          repo: snapshot.repo,
          number: snapshot.number,
        }], { companyId }, undefined, { deferConfirmationCommitEffects: effect => effects.push(effect) });
    }
  }

  async function applyInstallationEvent(database: Db, binding: GitHubBinding, event: LeasedEvent) {
    // Bindings are loaded before the Cloud request. Lock and read the grant
    // again so a refresh completed during that request cannot be overwritten.
    const [currentGrant] = await database.select().from(connectionGrants).where(and(
      eq(connectionGrants.id, binding.grantId),
      eq(connectionGrants.companyId, binding.companyId),
      eq(connectionGrants.status, "active"),
    )).for("update").limit(1);
    const currentProviderTenant = currentGrant?.providerTenant;
    const github = currentProviderTenant?.github;
    if (!github) return;
    // A newly bound instance can receive installation events from before OAuth
    // verified its repository list. Those events must not erase newer access.
    if (Date.parse(github.lastAccessRefreshAt ?? "") > Date.parse(event.createdAt)) {
      await withIgnoredAssignedMcpBackgroundRefreshInvalidation(() =>
        database.update(connectionGrants).set({
          providerTenant: {
            ...currentProviderTenant,
            github: { ...github, lastWebhookAt: now().toISOString(), webhookHealth: "healthy" },
          },
          updatedAt: now(),
        }).where(and(eq(connectionGrants.id, binding.grantId), eq(connectionGrants.companyId, binding.companyId))));
      return;
    }
    const unavailable = event.event === "installation" && (event.action === "deleted" || event.action === "suspend");
    const installationIds = unavailable
      ? github.installationIds.filter((id) => id !== binding.installationId)
      : [...new Set([...github.installationIds, binding.installationId])];
    const added = Array.isArray(event.payload.repositoriesAdded) ? event.payload.repositoriesAdded.length : 0;
    const removed = Array.isArray(event.payload.repositoriesRemoved) ? event.payload.repositoriesRemoved.length : 0;
    const repositoryCount = Math.max(
      0,
      unavailable && installationIds.length === 0
        ? 0
        : unavailable
          ? github.repositoryCount
          : github.repositoryCount + added - removed,
    );
    const providerTenant = {
      ...currentProviderTenant,
      github: {
        ...github,
        // Lifecycle webhooks carry IDs, not the user token’s complete repository view.
        // Discard the snapshot until Refresh access verifies it again.
        accessRevision: randomUUID(),
        ...(unavailable || github.bindingSync || !github.installationIds.includes(binding.installationId) ? { bindingSync: {
          id: randomUUID(), removeInstallationIds: [...new Set([
            ...(github.bindingSync?.removeInstallationIds ?? []), ...(unavailable ? [binding.installationId] : []),
          ])].filter(id => !installationIds.includes(id)),
        } } : {}),
        repositories: undefined,
        installationIds,
        installationCount: installationIds.length,
        repositoryCount,
        repositorySelection: repositoryCount === 0 ? "none" as const : github.repositorySelection,
        lastWebhookAt: now().toISOString(),
        webhookHealth: unavailable ? "unhealthy" as const : "healthy" as const,
      },
    };
    await notifyGitHubCredentialChange(database, { companyId: binding.companyId, config: { sourceTemplateKey: "github" } });
    const updateGrant = () =>
      database.update(connectionGrants).set({ providerTenant, updatedAt: now() })
        .where(and(eq(connectionGrants.id, binding.grantId), eq(connectionGrants.companyId, binding.companyId)));
    const accessUnchanged = !unavailable && githubGrantAccessUnchanged(github, providerTenant.github);
    if (accessUnchanged) {
      await withIgnoredAssignedMcpBackgroundRefreshInvalidation(updateGrant);
    } else {
      await updateGrant();
    }
    await notifyToolConnectionHealth(database, { companyId: binding.companyId, id: binding.connectionId });
    const nextHealthStatus = unavailable ? "failed" : "ok";
    const [currentConnection] = await database
      .select({ healthStatus: toolConnections.healthStatus })
      .from(toolConnections)
      .where(and(eq(toolConnections.id, binding.connectionId), eq(toolConnections.companyId, binding.companyId)))
      .limit(1);
    const healthStatusChanged = !currentConnection || currentConnection.healthStatus !== nextHealthStatus;
    await database.update(toolConnections).set({
      ...(healthStatusChanged ? { healthStatus: nextHealthStatus } : {}),
      healthMessage: unavailable
        ? "GitHub installation access was removed or suspended. Manage repository access on GitHub."
        : "GitHub installation and repository access are available.",
      healthCheckedAt: now(),
      lastHealthAt: now(),
      lastError: unavailable ? "GitHub installation unavailable" : null,
      updatedAt: now(),
    }).where(and(eq(toolConnections.id, binding.connectionId), eq(toolConnections.companyId, binding.companyId)));
  }

  async function processForCompany(companyId: string, bindings: GitHubBinding[], event: LeasedEvent) {
    const receiptAt = now();
    const normalizedEvent = { ...event, payload: normalizeLeasedPayload(event) };
    const [receipt] = await db.insert(connectionEventDeliveries).values({
      companyId,
      provider: event.provider,
      providerDeliveryId: event.id,
      event: event.event,
      action: event.action,
      installationId: event.installationId,
      repositoryId: event.repositoryId,
      normalizedPayload: normalizedEvent.payload,
      providerCreatedAt: new Date(event.createdAt),
      status: "received",
      attempts: 1,
      updatedAt: receiptAt,
    }).onConflictDoNothing().returning();
    if (!receipt) {
      const [existing] = await db.select().from(connectionEventDeliveries).where(and(
        eq(connectionEventDeliveries.companyId, companyId),
        eq(connectionEventDeliveries.provider, event.provider),
        eq(connectionEventDeliveries.providerDeliveryId, event.id),
      )).limit(1);
      if (existing?.status === "processed") return "duplicate" as const;

    }
    const postCommitPublications: ActivityPublication[] = [];
    const postCommitEffects: Array<(committedDb: Db) => Promise<void>> = [];
    let applied = true;
    try {
      const applyAndFinalize = async (database: Db) => {
        const [locked] = await database.select().from(connectionEventDeliveries).where(and(
          eq(connectionEventDeliveries.companyId, companyId), eq(connectionEventDeliveries.provider, event.provider),
          eq(connectionEventDeliveries.providerDeliveryId, event.id),
        )).for("update").limit(1);
        if (locked!.status === "processed") { applied = false; return; }
        if (!receipt) await database.update(connectionEventDeliveries).set({
          status: "received", attempts: sql`${connectionEventDeliveries.attempts} + 1`, lastError: null, updatedAt: receiptAt,
        }).where(eq(connectionEventDeliveries.id, locked!.id));
        if (event.event === "pull_request") await applyPullRequestEvent(database, companyId, normalizedEvent, postCommitEffects);
        if (event.event === "installation" || event.event === "installation_repositories") {
          for (const binding of bindings) await applyInstallationEvent(database, binding, normalizedEvent);
        } else {
          const touchedAt = now();
          for (const binding of bindings) {
            const github = binding.providerTenant.github;
            if (!github) continue;
            await withIgnoredAssignedMcpBackgroundRefreshInvalidation(() =>
              database.update(connectionGrants).set({
                // Update only webhook fields; a concurrent access/token refresh
                // owns the remaining metadata and must not be replaced here.
                providerTenant: sql`jsonb_set(${connectionGrants.providerTenant}, '{github}',
                  (${connectionGrants.providerTenant}->'github') || ${JSON.stringify({
                    lastWebhookAt: touchedAt.toISOString(), webhookHealth: "healthy",
                  })}::jsonb)`,
                updatedAt: touchedAt,
              }).where(and(
                eq(connectionGrants.id, binding.grantId),
                eq(connectionGrants.companyId, companyId),
                eq(connectionGrants.status, "active"),
                sql`${connectionGrants.providerTenant}->'github' is not null`,
              )));
          }
        }
        const finishedAt = now();
        await database.update(connectionEventDeliveries).set({
          status: "processed",
          processedAt: finishedAt,
          lastError: null,
          updatedAt: finishedAt,
        }).where(and(
          eq(connectionEventDeliveries.companyId, companyId),
          eq(connectionEventDeliveries.provider, event.provider),
          eq(connectionEventDeliveries.providerDeliveryId, event.id),
        ));
        await logActivity(database, {
          companyId,
          actorType: "system",
          actorId: "system:github-webhook",
          action: "tool_connection.webhook_processed",
          entityType: "tool_connection",
          entityId: bindings[0]!.connectionId,
          details: {
            provider: "github",
            event: event.event,
            action: event.action,
            deliveryId: event.id,
            installationId: event.installationId,
            repositoryId: event.repositoryId,
          },
        }, postCommitPublications);
      };
      await db.transaction(async (tx) => applyAndFinalize(tx as unknown as Db));
    } catch (error) {
      await db.update(connectionEventDeliveries).set({
        status: "failed",
        lastError: error instanceof Error ? error.message.slice(0, 500) : "GitHub event processing failed",
        updatedAt: now(),
      }).where(and(
        eq(connectionEventDeliveries.companyId, companyId),
        eq(connectionEventDeliveries.provider, event.provider),
        eq(connectionEventDeliveries.providerDeliveryId, event.id),
        ne(connectionEventDeliveries.status, "processed"),
      ));
      throw error;
    }
    // Persistence is complete at this point (and installation deltas have
    // committed). A synchronous live-event subscriber must not turn that
    // durable success back into a retryable receipt and replay the delta.
    for (const publication of postCommitPublications) {
      try {
        publishActivity(publication);
      } catch (error) {
        logger.warn({
          err: error,
          companyId,
          providerDeliveryId: event.id,
        }, "GitHub webhook activity publication failed after commit");
      }
    }
    for (const effect of postCommitEffects) await effect(db);
    return applied ? "processed" as const : "duplicate" as const;
  }

  const mergePollResult = (total: GitHubConnectionEventPollResult, part: GitHubConnectionEventPollResult) => {
    total.leased += part.leased; total.processed += part.processed; total.duplicate += part.duplicate;
    total.ignored += part.ignored; total.failed += part.failed;
  };

  function syncDrainRetryState(drain: DrainTarget, state: DrainRetryState): void {
    const nextScopeKey = scopeFilterKey(drain.scope);
    if (state.connector !== drain.connector) {
      state.connector = drain.connector;
      state.scopeKey = nextScopeKey;
      state.nextPollAt = 0;
      state.backoffUntil = 0;
      state.failures = 0;
      state.emptyPolls = 0;
      return;
    }
    if (state.scopeKey !== nextScopeKey) {
      state.scopeKey = nextScopeKey;
      state.nextPollAt = 0;
    }
  }

  async function runPoll(pollInput: { forSetup?: boolean; forDelivery?: boolean; forPlanRefresh?: boolean }): Promise<GitHubConnectionEventPollResult> {
    const pass = negotiator.beginPass();
    let plan: { primary: DrainTarget | null; secondary: DrainTarget[] };
    try {
      plan = await resolveDrainPlan();
    } catch (error) {
      primaryRetryState.nextPollAt = Math.max(primaryRetryState.nextPollAt, now().getTime() + 5_000);
      negotiator.settlePass(pass.id, error);
      negotiator.endPass(pass);
      throw error;
    }
    const activeSecondaryKeys = new Set(plan.secondary.map((drain) => drain.key));
    for (const key of secondaryRetryStates.keys()) {
      if (!activeSecondaryKeys.has(key)) secondaryRetryStates.delete(key);
    }
    if (!plan.primary) {
      primaryRetryState.connector = undefined;
      primaryRetryState.scopeKey = undefined;
      primaryRetryState.nextPollAt = Number.POSITIVE_INFINITY;
      primaryRetryState.backoffUntil = 0;
      primaryRetryState.failures = 0;
    } else {
      syncDrainRetryState(plan.primary, primaryRetryState);
    }
    for (const drain of plan.secondary) {
      syncDrainRetryState(drain, retryStateFor(drain));
    }
    if (!plan.primary && plan.secondary.length === 0) {
      // No broker connector is currently running (e.g. unconfigured or restarting).
      // Keeping `nextPollAt = Infinity` avoids idle SQL polling while down;
      // `registerGitHubConnectionEventWork` wakes this owner via
      // `workerManager.onWorkerReady` / `onConfigApplied` when a broker recovers.
      negotiator.settlePass(pass.id, new Error("Connection event connector is unavailable"));
      negotiator.endPass(pass);
      return { leased: 0, processed: 0, duplicate: 0, ignored: 0, failed: 0 };
    }

    let snapshotPromise: Promise<DrainConsumerSnapshot> | null = null;
    const loadSnapshot = () => {
      if (!snapshotPromise) {
        snapshotPromise = (async () => {
          const allBindings = await activeBindings();
          const allGithubBots = await db.select().from(chatEndpoints).where(and(
            eq(chatEndpoints.provider, "github"),
            sql`${chatEndpoints.setup}->'github'->>'cloudRegistrationId' is not null`,
            sql`${chatEndpoints.status} not in ('archived', 'disabled')`,
            sql`exists (select 1 from companies where id = ${chatEndpoints.companyId} and status <> 'archived')`,
          ));
          const allSlackBots = await db.select().from(chatEndpoints).where(and(
            eq(chatEndpoints.provider, "slack"),
            sql`${chatEndpoints.setup}->'slackCloudEvents' is not null`,
            sql`${chatEndpoints.status} in ('active','verifying','attention')`,
            sql`exists (select 1 from companies where id = ${chatEndpoints.companyId} and status <> 'archived')`,
          ));
          return { allBindings, allGithubBots, allSlackBots };
        })();
      }
      return snapshotPromise;
    };

    const shouldRunDrain = (drain: DrainTarget, state: DrainRetryState): boolean => {
      const time = now().getTime();
      const hasNeg = negotiator.hasPendingForDrain(drain);
      if (time < state.backoffUntil && !hasNeg) return false;
      if (!pollInput.forDelivery && !pollInput.forSetup && !hasNeg && time < state.nextPollAt) return false;
      return true;
    };

    try {
      const total: GitHubConnectionEventPollResult = { leased: 0, processed: 0, duplicate: 0, ignored: 0, failed: 0 };
      let globalError: unknown;
      let hasGlobalError = false;

      const drainTasks: Promise<void>[] = [];
      if (plan.primary && shouldRunDrain(plan.primary, primaryRetryState)) {
        const primaryDrain = plan.primary;
        drainTasks.push((async () => {
          try {
            mergePollResult(total, await drainConnectorEvents(primaryDrain, pass, primaryRetryState, loadSnapshot));
          } catch (error) {
            hasGlobalError = true;
            globalError = error;
            negotiator.settleForDrain(pass, primaryDrain, error);
            if (plan.secondary.length > 0) {
              logger.warn(
                { drainKey: primaryDrain.key, pluginId: primaryDrain.pluginId, err: error },
                "Global webhook broker drain failed; continuing company-scoped drains",
              );
            }
          }
        })());
      }

      for (const drain of plan.secondary) {
        const state = retryStateFor(drain);
        if (!shouldRunDrain(drain, state)) continue;
        drainTasks.push((async () => {
          try {
            mergePollResult(total, await drainConnectorEvents(drain, pass, state, loadSnapshot));
          } catch (error) {
            negotiator.settleForDrain(pass, drain, error);
            logger.warn(
              { drainKey: drain.key, pluginId: drain.pluginId, err: error },
              "Scoped webhook broker drain failed",
            );
          }
        })());
      }

      await Promise.all(drainTasks);

      // Reject any negotiation from this pass whose target has no active drain
      // (for example, global connector unavailable or a company without a broker).
      negotiator.settlePass(pass.id, new Error("Connection event connector is unavailable"));

      if (hasGlobalError && plan.secondary.length === 0) {
        throw globalError;
      }
      return total;
    } finally {
      negotiator.endPass(pass);
      try {
        nextEnrollmentAt = await reconcilePendingSlackCloudEnrollments(db, now(), {
          workerManager: options.pluginWorkerManager,
          env: options.env,
        });
      } catch {
        const time = now().getTime();
        nextEnrollmentAt = time + 5_000;
        if (time >= nextEnrollmentDiagnosticAt) {
          nextEnrollmentDiagnosticAt = time + 300_000;
          logger.warn({ reason: "enrollment_reconcile_unavailable" }, "Slack enrollment responsibility retained");
        }
      }
      let formsAt: number | null = null;
      try { formsAt = await reconcileRegisteredSlackFormWork(db, now()); }
      catch { formsAt = now().getTime() + 5_000; }
      const next = Math.min(nextEnrollmentAt ?? Number.POSITIVE_INFINITY, formsAt ?? Number.POSITIVE_INFINITY);
      nextEnrollmentAt = Number.isFinite(next) ? next : null;
    }
  }

  async function drainConnectorEvents(
    drain: DrainTarget,
    pass: NegotiationPass,
    state: DrainRetryState,
    loadSnapshot: () => Promise<DrainConsumerSnapshot>,
  ): Promise<GitHubConnectionEventPollResult> {
    const { connector, scope } = drain;
    try {
      const snapshot = await loadSnapshot();
      const {
        identity,
        hasConsumer,
        bindings,
        bots,
        identityLookupFailed,
        identityRetryAtMs,
        identityFailureError,
      } = await resolveDrainConsumerIdentity(
        db,
        connector,
        scope,
        snapshot,
        {
          nowMs: now().getTime(),
          getNextDiagnosticAt: () => nextEnrollmentDiagnosticAt,
          setNextDiagnosticAt: (at) => { nextEnrollmentDiagnosticAt = at; },
        },
      );
      if (!identity) {
        negotiator.settleForDrain(pass, drain, new Error("Connection event consumer is unavailable"));
        if (identityLookupFailed) {
          recordDrainLeaseFailure(
            state,
            now().getTime(),
            identityFailureError ?? new PaperclipCloudConnectorError("Webhook broker identity lookup failed", "CONNECTOR_UNAVAILABLE"),
            random,
            connectionEventLeaseBackoffMs,
          );
          if (identityRetryAtMs !== undefined && Number.isFinite(identityRetryAtMs)) {
            state.backoffUntil = Math.max(state.backoffUntil, identityRetryAtMs);
            state.nextPollAt = Math.max(state.nextPollAt, identityRetryAtMs);
          }
        } else {
          state.failures = 0;
          state.backoffUntil = 0;
          state.nextPollAt = Number.POSITIVE_INFINITY;
        }
        return { leased: 0, processed: 0, duplicate: 0, ignored: 0, failed: 0 };
      }
      const first = identity;
      pass.activeLeaseDrains.add(drain);
      let lease: Awaited<ReturnType<PaperclipCloudConnector["leaseEvents"]>>;
      try {
        lease = await connector.leaseEvents({
          subject: first.subject,
          companyId: first.companyId,
          eventWakeVersion: forcePolling ? 0 : 1,
        });
      } finally {
        pass.activeLeaseDrains.delete(drain);
      }
      recordDrainLeaseSuccess(state, now().getTime(), {
        hasConsumer,
        forcePolling,
        eventWakeVersion: connector.eventWakeVersion?.(),
        hasBots: bots.length > 0,
        hadEvents: Boolean(lease),
      });
      // Settle at the signed response BEFORE any event callback can await this
      // same handoff. The original service still owns all dispatch and ACK work.
      negotiator.settleForDrain(pass, drain);
      if (!lease) {
        return { leased: 0, processed: 0, duplicate: 0, ignored: 0, failed: 0 };
      }
      const result: GitHubConnectionEventPollResult = {
        leased: lease.events.length + (lease.failedEventIds?.length ?? 0),
        processed: 0,
        duplicate: 0,
        ignored: 0,
        failed: lease.failedEventIds?.length ?? 0,
      };
      const acknowledge: string[] = [];
      const formCompanies = new Map<string, string>();
      const singleCompanyId = singleScopedCompanyId(scope);
      const botDispatchOptions = scope.mode === "all"
        ? undefined
        : {
            ...(singleCompanyId ? { expectedCompanyId: singleCompanyId } : {}),
            isCompanyAllowed: (companyId: string) => companyAllowedInScope(scope, companyId),
          };
      for (const event of lease.events) {
        if (event.provider === "imessage-photon") {
          if (scope.mode !== "all") {
            const eventCompanyId = extractScopedEventCompanyId(event);
            if (!eventCompanyId || !companyAllowedInScope(scope, eventCompanyId)) {
              logger.warn(
                { drainKey: drain.key, deliveryId: event.id.slice(0, 200), provider: event.provider },
                "Rejected cross-company webhook event from scoped broker drain",
              );
              result.failed += 1;
              continue;
            }
          }
          try { await dispatchPhotonCloudEvent(db, event); acknowledge.push(event.id); result.processed += 1; }
          catch { result.failed += 1; }
          continue;
        }
        if (event.provider === "slack") {
          if (scope.mode !== "all") {
            const eventCompanyId = extractScopedEventCompanyId(event);
            if (!eventCompanyId || !companyAllowedInScope(scope, eventCompanyId)) {
              logger.warn(
                { drainKey: drain.key, deliveryId: event.id.slice(0, 200), provider: event.provider },
                "Rejected cross-company webhook event from scoped broker drain",
              );
              result.failed += 1;
              continue;
            }
          }
          try {
            await dispatchSlackCloudEvent(db, event);
            if (/^slack_form_[a-f0-9]{64}$/.test(event.id)) {
              const packet = event.payload.slackFormOpen;
              if (!packet || typeof packet !== "object" || Array.isArray(packet)) throw new SlackCloudReceiptError("form_ack_company_missing", "attention");
              formCompanies.set(event.id, parseSlackFormOperation(Reflect.get(packet, "operation")).binding.companyId);
            }
            acknowledge.push(event.id); result.processed += 1;
          }
          catch (error) {
            const code = error instanceof SlackCloudReceiptError ? error.code : "owner_or_admission_unavailable";
            const disposition = error instanceof SlackCloudReceiptError ? error.disposition : "retry";
            const time = now().getTime();
            if (time - (slackDiagnostics.get(event.id) ?? Number.NEGATIVE_INFINITY) >= 300_000) {
              if (slackDiagnostics.size >= 1000) slackDiagnostics.delete(slackDiagnostics.keys().next().value!);
              slackDiagnostics.set(event.id, time);
              logger.warn({ deliveryId: event.id.slice(0, 200), reason: code, disposition,
                recoveryExpiresAt: Number.isFinite(Date.parse(event.createdAt)) ? new Date(Date.parse(event.createdAt) + 30 * 24 * 60 * 60_000).toISOString() : null }, "Slack connector receipt requires attention");
            }
            if (disposition === "invalid") { acknowledge.push(event.id); result.ignored += 1; }
            else result.failed += 1;
          }
          continue;
        }
        if (event.payload.githubApp !== undefined) {
          try {
            await dispatchGitHubBotCloudEvent(db, event, botDispatchOptions);
            acknowledge.push(event.id);
            result.processed += 1;
          } catch {
            result.failed += 1;
          }
          continue;
        }
        const matched = bindings.filter((binding) => event.bindingIds.includes(binding.id));
        if (matched.length === 0) {
          const hasOutOfScopeBinding = scope.mode !== "all"
            && snapshot.allBindings.some(
              (binding) => !companyAllowedInScope(scope, binding.companyId) && event.bindingIds.includes(binding.id),
            );
          if (hasOutOfScopeBinding) {
            logger.warn(
              { drainKey: drain.key, deliveryId: event.id.slice(0, 200), provider: event.provider },
              "Rejected cross-company webhook event from scoped broker drain",
            );
            result.failed += 1;
            continue;
          }
          result.ignored += 1;
          acknowledge.push(event.id);
          continue;
        }
        try {
          const companies = new Map<string, GitHubBinding[]>();
          for (const binding of matched) companies.set(binding.companyId, [...(companies.get(binding.companyId) ?? []), binding]);
          for (const [companyId, companyBindings] of companies) {
            const scopedEvent = scope.mode === "all"
              ? event
              : { ...event, bindingIds: companyBindings.map((binding) => binding.id) };
            const status = await processForCompany(companyId, companyBindings, scopedEvent);
            result[status] += 1;
          }
          acknowledge.push(event.id);
        } catch {
          result.failed += 1;
        }
      }
      if (acknowledge.length > 0) {
        if (formCompanies.size > 0 && connector.ensureIdentity) {
          await connector.ensureIdentity();
        }
        await acknowledgeSlackFormDeliveries(db, { connector,
          values: { subject: first.subject, companyId: first.companyId, leaseId: lease.leaseId, deliveryIds: acknowledge }, companies: formCompanies });
      }
      for (const deliveryId of lease.failedEventIds ?? []) {
        logger.warn({ deliveryId, reason: "inner_event_authentication_failed" },
          "GitHub connector event retained for retry");
      }
      return result;
    } catch (error) {
      // Any drain failure — including acknowledgement failures after a push-wake
      // lease set `nextPollAt = Infinity` — must record a per-drain retry deadline
      // (honoring broker `retryAt` when present) before the caller logs or swallows it.
      recordDrainLeaseFailure(state, now().getTime(), error, random, connectionEventLeaseBackoffMs);
      throw error;
    }
  }

  return {
    pluginWorkerManager: options.pluginWorkerManager,
    joinEventWakeEnrollment: negotiator.join,
    declineEventWakeEnrollment: negotiator.declineAll,
    nextPollAt: () => {
      const next = Math.min(
        negotiator.hasPending() ? now().getTime() : Number.POSITIVE_INFINITY,
        earliestDrainPollAt(),
        nextEnrollmentAt ?? Number.POSITIVE_INFINITY,
      );
      return Number.isFinite(next) ? next : null;
    },
    pollOnce(input: { forSetup?: boolean; forDelivery?: boolean; forPlanRefresh?: boolean } = {}): Promise<GitHubConnectionEventPollResult> {
      // A manager actively awaiting a dedicated App's signed ping must not
      // inherit a personal connection's old empty-queue backoff. This is a
      // bounded readiness probe, not an additional background polling loop.
      if (inFlight) return inFlight;
      const time = now().getTime();
      const dueAt = input.forSetup
        ? nextSetupPollAt
        : Math.min(
            negotiator.hasPending() ? time : Number.POSITIVE_INFINITY,
            earliestDrainPollAt(),
            nextEnrollmentAt ?? Number.POSITIVE_INFINITY,
          );
      if (!input.forDelivery && !input.forPlanRefresh && time < dueAt) {
        return Promise.resolve({ leased: 0, processed: 0, duplicate: 0, ignored: 0, failed: 0 });
      }
      nextSetupPollAt = time + 5_000;
      const work = runPoll(input).finally(() => { if (inFlight === work) inFlight = null; });
      inFlight = work;
      return work;
    },
  };
}
