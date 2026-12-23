import { randomUUID } from "node:crypto";
import { and, eq, gt, or, sql } from "drizzle-orm";
import { chatEndpoints, chatSlackRegistrations, toolConnections, type Db } from "@paperclipai/db";
import { createPaperclipCloudConnector, paperclipCloudConnectorConfigFromEnv, PaperclipCloudConnectorError, type PaperclipCloudConnector } from "../../paperclip-cloud-connector.js";
import type { PluginWorkerManager } from "../../plugin-worker-manager.js";
import {
  hasRegisteredWebhookBrokerManager,
  probeWebhookBrokerPluginIdentityStatus,
  resolveAuthorizedWebhookBrokerPlugin,
  resolveAuthorizedWebhookBrokersForCompanies,
  resolveCompanyWebhookBrokerConnector,
  type AuthorizedWebhookBrokerPlugin,
  type WebhookBrokerIdentity,
  type WebhookBrokerIdentityResolution,
} from "../../webhook-broker-plugin.js";
import type { CredentialMutationLeaseGuard } from "../../chat-credential-mutation-lease.js";
import type { createChatCredentials } from "../credentials.js";
import type { InternalSetupState } from "../runtime-types.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../../delivery-work-notifications.js";
import { notifyChatPublicationWork } from "../../chat-work-notifications.js";
import { logger } from "../../../middleware/logger.js";
import { HttpError } from "../../../errors.js";

import { resolveSlackCloudSigningSecret } from "./cloud-signing-secret.js";
import { SlackCloudReceiptError } from "./cloud-event.js";
import { clearWaitingSlackFormPublicationDeadlines } from "./form-owner.js";

type Intent = NonNullable<InternalSetupState["slackCloudIntent"]>;
class SlackEnrollmentFailure extends Error {
  constructor(readonly code: string) { super(code); }
}

type Owner = (endpointId: string) => Promise<void>;
const owners = new WeakMap<Db, Owner>();

export function registerSlackCloudEnrollmentOwner(db: Db, owner: Owner) {
  owners.set(db, owner);
  return () => { if (owners.get(db) === owner) owners.delete(db); };
}

function slackCloudEnrollmentIsActive(endpoint: { status: string }, connection: { status: string; enabled: boolean }) {
  return ["active", "verifying", "attention"].includes(endpoint.status) && connection.status === "active" && connection.enabled;
}

export interface SlackEventsBrokerAccessOptions {
  workerManager?: PluginWorkerManager | null;
  env?: NodeJS.ProcessEnv;
}

const SLACK_ENROLLMENT_SCAN_BATCH_SIZE = 64;
const SLACK_ENROLLMENT_TRANSIENT_IDENTITY_RETRY_MS = 15_000;

function readLegacySlackIdentity(env?: NodeJS.ProcessEnv): WebhookBrokerIdentity | null {
  try {
    const config = paperclipCloudConnectorConfigFromEnv(env);
    return config ? Object.freeze({ instanceId: config.instanceId, environment: config.environment }) : null;
  } catch {
    return null;
  }
}

function readRowIntent(row: { slackCloudIntent?: Intent | null; setup?: unknown } | undefined): Intent | undefined {
  if (!row) return undefined;
  if ("slackCloudIntent" in row) return row.slackCloudIntent ?? undefined;
  return (row.setup as InternalSetupState | undefined)?.slackCloudIntent;
}

function readRowRuntimeGeneration(row: { runtimeGeneration?: string | number | null; setup?: unknown }): number {
  if ("runtimeGeneration" in row) return Number(row.runtimeGeneration ?? 0);
  return Number((row.setup as InternalSetupState | undefined)?.runtimeGeneration ?? 0);
}

export async function resolveSlackEventsConnectorIdentityStatus(
  db: Db,
  companyId?: string,
  options: SlackEventsBrokerAccessOptions & { now?: () => Date } = {},
): Promise<WebhookBrokerIdentityResolution> {
  const legacyIdentity = readLegacySlackIdentity(options.env);
  if (hasRegisteredWebhookBrokerManager(db, options.workerManager)) {
    const plugin = await resolveAuthorizedWebhookBrokerPlugin(db, {
      companyId: companyId ?? null,
      channel: "slack-events",
      method: "runChannelBrokerOperation",
      requireOperatorTrusted: true,
      workerManager: options.workerManager,
      env: options.env,
    });
    if (plugin) {
      const resolution = await probeWebhookBrokerPluginIdentityStatus(plugin, {
        channel: "slack-events",
        env: options.env,
        now: options.now,
      });
      if (resolution.identity) {
        return resolution;
      }
      if (legacyIdentity) {
        return { identity: legacyIdentity, transientFailure: false };
      }
      return resolution;
    }
  }
  return { identity: legacyIdentity, transientFailure: false };
}

export async function resolveSlackEventsConnectorIdentity(
  db: Db,
  companyId?: string,
  options: SlackEventsBrokerAccessOptions = {},
): Promise<WebhookBrokerIdentity | null> {
  const resolution = await resolveSlackEventsConnectorIdentityStatus(db, companyId, options);
  return resolution.identity;
}

export async function stageSlackCloudEnrollmentIntent(
  db: Db,
  endpointId: string,
  actorUserId: string | null | undefined,
  options: SlackEventsBrokerAccessOptions = {},
) {
  const [current] = await db.select({ endpoint: chatEndpoints, connection: toolConnections }).from(chatEndpoints)
    .innerJoin(toolConnections, and(eq(toolConnections.id, chatEndpoints.connectionId), eq(toolConnections.companyId, chatEndpoints.companyId)))
    .where(eq(chatEndpoints.id, endpointId)).limit(1);
  if (!current || current.endpoint.provider !== "slack") return;
  const endpoint = current.endpoint, setup = endpoint.setup as InternalSetupState;
  const config = await resolveSlackEventsConnectorIdentity(db, endpoint.companyId, options);
  const generation = Number(setup.runtimeGeneration ?? 0);
  const active = slackCloudEnrollmentIsActive(endpoint, current.connection);
  const custodyInstance = setup.slackCloudIntent?.instanceId ?? setup.slackCloudInstanceId;
  const custodySubject = setup.slackCloudIntent?.subject ?? setup.slackCloudSubject;
  const oldRetired = !setup.slackCloudIntent && setup.slackCloudInstanceId
    && Number.isSafeInteger(setup.slackCloudRetiredGeneration) && Number(setup.slackCloudRetiredGeneration) >= 1
    && Number(setup.slackCloudRetiredGeneration) >= (setup.slackCloudEvents?.runtimeGeneration ?? 1);
  const changingInstance = !!custodyInstance && !!config && custodyInstance !== config.instanceId;
  const mayReplace = active && changingInstance && oldRetired && !!actorUserId
    && generation > Number(setup.slackCloudRetiredGeneration);
  const blocked = changingInstance && !mayReplace;
  const instanceId = mayReplace ? config!.instanceId : custodyInstance ?? config?.instanceId;
  const subject = blocked || !active ? custodySubject ?? actorUserId : actorUserId ?? custodySubject;
  if (!instanceId || !subject || !Number.isSafeInteger(generation) || generation < 1) return;
  if (setup.slackCloudIntent?.runtimeGeneration === generation && setup.slackCloudIntent.active === active
    && setup.slackCloudIntent.instanceId === instanceId && setup.slackCloudIntent.subject === subject) return;
  if (!blocked && setup.slackCloudInstanceId === instanceId && setup.slackCloudSubject === subject
    && (active ? setup.slackCloudEvents?.runtimeGeneration === generation : setup.slackCloudRetiredGeneration === generation)) return;
  const [registration] = active ? await db.select({ appId: chatSlackRegistrations.appId }).from(chatSlackRegistrations)
    .where(and(eq(chatSlackRegistrations.endpointId, endpointId), eq(chatSlackRegistrations.companyId, endpoint.companyId))).limit(1) : [];
  const appId = registration?.appId ?? setup.slackCloudEvents?.appId;
  if (active && (!appId || !endpoint.providerAccountId)) return;
  const intent: Intent = { version: 1, id: randomUUID(), subject, instanceId, companyId: endpoint.companyId, endpointId,
    publicId: endpoint.publicId, connectionId: endpoint.connectionId, runtimeGeneration: generation, active,
    ...(active ? { appId: appId!, teamId: endpoint.providerAccountId! } : {}), attempts: 0, nextAttemptAt: config && !blocked ? new Date().toISOString() : null,
    ...(blocked ? { failureCode: "instance_replacement_requires_retirement" } : !config ? { failureCode: "connector_configuration_unavailable" } : {}) };
  const wakePublications = !active || !config || blocked;
  await notifyDeliveryWork(db, DELIVERY_QUEUES.connectionEvents);
  if (wakePublications) await notifyChatPublicationWork(db);
  await db.update(chatEndpoints).set({
    lastError: config && !blocked ? sql`${chatEndpoints.lastError}` : "Slack Cloud event registration requires attention",
    setup: sql`jsonb_set(${chatEndpoints.setup}, '{slackCloudIntent}', ${JSON.stringify(intent)}::jsonb)` })
    .where(and(eq(chatEndpoints.id, endpointId), eq(chatEndpoints.companyId, endpoint.companyId)));
  if (wakePublications) await clearWaitingSlackFormPublicationDeadlines(db, { companyId: endpoint.companyId, id: endpointId });
}

export async function reconcilePendingSlackCloudEnrollments(
  db: Db,
  now: Date,
  options: SlackEventsBrokerAccessOptions = {},
): Promise<number | null> {
  const hasManager = hasRegisteredWebhookBrokerManager(db, options.workerManager);
  const legacyConfig = hasManager
    ? (() => { try { return paperclipCloudConnectorConfigFromEnv(options.env); } catch { return null; } })()
    : paperclipCloudConnectorConfigFromEnv(options.env);
  if (!hasManager && !legacyConfig) return null;
  const legacyIdentity: WebhookBrokerIdentity | null = legacyConfig
    ? Object.freeze({ instanceId: legacyConfig.instanceId, environment: legacyConfig.environment })
    : null;
  const nowFn = () => now;
  const companyResolutions = new Map<string, WebhookBrokerIdentityResolution>();
  const pluginProbes = new Map<string, Promise<WebhookBrokerIdentityResolution>>();
  const probePlugin = (plugin: AuthorizedWebhookBrokerPlugin) => {
    let pending = pluginProbes.get(plugin.pluginId);
    if (!pending) {
      pending = probeWebhookBrokerPluginIdentityStatus(plugin, {
        channel: "slack-events",
        env: options.env,
        now: nowFn,
      });
      pluginProbes.set(plugin.pluginId, pending);
    }
    return pending;
  };
  const preloadCompanyResolutions = async (companyIds: readonly string[]) => {
    const missing = [...new Set(companyIds.filter((id) => !companyResolutions.has(id)))];
    if (missing.length === 0) return;
    if (!hasManager) {
      for (const companyId of missing) {
        companyResolutions.set(companyId, { identity: legacyIdentity, transientFailure: false });
      }
      return;
    }
    const pluginsByCompany = await resolveAuthorizedWebhookBrokersForCompanies(db, missing, {
      channel: "slack-events",
      method: "runChannelBrokerOperation",
      requireOperatorTrusted: true,
      workerManager: options.workerManager,
      env: options.env,
    });
    const uniquePlugins = new Map<string, AuthorizedWebhookBrokerPlugin>();
    for (const plugin of pluginsByCompany.values()) {
      if (plugin) uniquePlugins.set(plugin.pluginId, plugin);
    }
    const resolvedByPlugin = new Map<string, WebhookBrokerIdentityResolution>();
    await Promise.all(
      [...uniquePlugins.values()].map(async (plugin) => {
        resolvedByPlugin.set(plugin.pluginId, await probePlugin(plugin));
      }),
    );
    for (const companyId of missing) {
      const plugin = pluginsByCompany.get(companyId);
      if (plugin) {
        const probe = resolvedByPlugin.get(plugin.pluginId) ?? { identity: null, transientFailure: false };
        if (probe.identity) {
          companyResolutions.set(companyId, probe);
        } else if (legacyIdentity) {
          companyResolutions.set(companyId, { identity: legacyIdentity, transientFailure: false });
        } else {
          companyResolutions.set(companyId, probe);
        }
      } else {
        companyResolutions.set(companyId, { identity: legacyIdentity, transientFailure: false });
      }
    }
  };
  const recoverable = and(
    sql`${chatEndpoints.setup}->'slackCloudIntent'->>'nextAttemptAt' is null`,
    sql`${chatEndpoints.setup}->'slackCloudIntent'->>'failureCode' = 'connector_configuration_unavailable'`,
  );
  const scheduled = and(eq(chatEndpoints.provider, "slack"), or(
    sql`${chatEndpoints.setup}->'slackCloudIntent'->>'nextAttemptAt' is not null`, recoverable));
  const order = sql`coalesce(${chatEndpoints.setup}->'slackCloudIntent'->>'nextAttemptAt', '')`;
  const owner = owners.get(db);
  const deadline = (
    intent: Intent | undefined,
    resolution: WebhookBrokerIdentityResolution,
  ): { dueAt: number; runnable: boolean } => {
    if (!intent) return { dueAt: Number.POSITIVE_INFINITY, runnable: false };
    if (!resolution.identity) {
      if (!resolution.transientFailure) {
        return { dueAt: Number.POSITIVE_INFINITY, runnable: false };
      }
      const isPending = intent.nextAttemptAt !== null
        || intent.failureCode === "connector_configuration_unavailable";
      if (!isPending) return { dueAt: Number.POSITIVE_INFINITY, runnable: false };
      const intentDue = intent.nextAttemptAt === null
        ? now.getTime()
        : (() => {
            const parsed = Date.parse(intent.nextAttemptAt);
            return Number.isFinite(parsed) ? parsed : now.getTime();
          })();
      const retryAt = resolution.retryAtMs !== undefined && Number.isFinite(resolution.retryAtMs)
        ? Math.max(now.getTime() + 1_000, resolution.retryAtMs)
        : now.getTime() + SLACK_ENROLLMENT_TRANSIENT_IDENTITY_RETRY_MS;
      return { dueAt: Math.max(intentDue, retryAt), runnable: false };
    }
    if (intent.nextAttemptAt === null) {
      return intent.failureCode === "connector_configuration_unavailable" && intent.instanceId === resolution.identity.instanceId
        ? { dueAt: now.getTime(), runnable: true }
        : { dueAt: Number.POSITIVE_INFINITY, runnable: false };
    }
    const parsed = Date.parse(intent.nextAttemptAt);
    return { dueAt: Number.isFinite(parsed) ? parsed : now.getTime(), runnable: true };
  };
  let next = Number.POSITIVE_INFINITY;
  let ranOne = false;
  let cursor: { orderKey: string; id: string } | undefined;
  for (;;) {
    const cursorCondition = cursor
      ? or(
          sql`${order} > ${cursor.orderKey}`,
          and(sql`${order} = ${cursor.orderKey}`, gt(chatEndpoints.id, cursor.id)),
        )
      : undefined;
    const batch = await db
      .select({
        id: chatEndpoints.id,
        companyId: chatEndpoints.companyId,
        publicId: chatEndpoints.publicId,
        connectionId: chatEndpoints.connectionId,
        slackCloudIntent: sql<Intent | null>`${chatEndpoints.setup}->'slackCloudIntent'`,
        runtimeGeneration: sql<string | number | null>`${chatEndpoints.setup}->>'runtimeGeneration'`,
      })
      .from(chatEndpoints)
      .where(and(scheduled, cursorCondition))
      .orderBy(order, chatEndpoints.id)
      .limit(SLACK_ENROLLMENT_SCAN_BATCH_SIZE);
    if (batch.length === 0) break;
    await preloadCompanyResolutions(batch.map((row) => row.companyId));
    let canStopEarly = false;
    for (const endpoint of batch) {
      const intent = readRowIntent(endpoint);
      const resolution = companyResolutions.get(endpoint.companyId) ?? { identity: legacyIdentity, transientFailure: false };
      const evaluated = deadline(intent, resolution);
      let due = evaluated.dueAt;
      if (!Number.isFinite(due)) continue;
      if (!ranOne && evaluated.runnable && due <= now.getTime()) {
        ranOne = true;
        if (owner) {
          try { await owner(endpoint.id); }
          catch (error) {
            if (error instanceof HttpError && error.status === 409 && error.details && typeof error.details === "object"
              && "code" in error.details && error.details.code === "chat_endpoint_credentials_busy") {
              try {
                if (intent && intent.companyId === endpoint.companyId && intent.endpointId === endpoint.id
                  && intent.publicId === endpoint.publicId && intent.connectionId === endpoint.connectionId
                  && intent.runtimeGeneration === readRowRuntimeGeneration(endpoint)) {
                  await db.transaction(async tx => {
                    const sameIntent = and(eq(chatEndpoints.id, endpoint.id), eq(chatEndpoints.companyId, intent.companyId),
                      eq(chatEndpoints.provider, "slack"), eq(chatEndpoints.publicId, intent.publicId), eq(chatEndpoints.connectionId, intent.connectionId),
                      sql`${chatEndpoints.setup}->'runtimeGeneration' = ${JSON.stringify(intent.runtimeGeneration)}::jsonb`,
                      sql`${chatEndpoints.setup}->'slackCloudIntent' = ${JSON.stringify(intent)}::jsonb`);
                    const [owned] = await tx.select({ id: chatEndpoints.id }).from(chatEndpoints).where(sameIntent).for("update").limit(1);
                    if (!owned) return;
                    await notifyDeliveryWork(tx, DELIVERY_QUEUES.connectionEvents);
                    const retry = { ...intent, attempts: Math.min(intent.attempts + 1, 1_000_000), failureCode: "credential_lease_busy",
                      nextAttemptAt: new Date(Date.now() + Math.min(300_000, 5_000 * 2 ** Math.min(intent.attempts, 6))).toISOString() };
                    const updated = await tx.update(chatEndpoints).set({
                      setup: sql`jsonb_set(${chatEndpoints.setup}, '{slackCloudIntent}', ${JSON.stringify(retry)}::jsonb)`,
                    }).where(sameIntent).returning({ id: chatEndpoints.id });
                    if (updated.length !== 1) throw new Error("Slack enrollment busy retry custody changed");
                  });
                }
              } catch (retryError) { throw new AggregateError([error, retryError], "Slack enrollment busy retry persistence failed"); }
            }
            throw error;
          }
        }
        else logger.warn({ endpointId: endpoint.id, reason: "slack_enrollment_owner_not_ready" }, "Slack enrollment responsibility retained");
        const [updated] = await db
          .select({ slackCloudIntent: sql<Intent | null>`${chatEndpoints.setup}->'slackCloudIntent'` })
          .from(chatEndpoints)
          .where(eq(chatEndpoints.id, endpoint.id))
          .limit(1);
        const retained = readRowIntent(updated);
        due = !owner ? now.getTime() + 5_000 : deadline(retained, resolution).dueAt;
      }
      next = Math.min(next, due);
      if (intent?.nextAttemptAt !== null && Number.isFinite(next) && next <= due && (ranOne || next > now.getTime())) {
        const rawDue = intent?.nextAttemptAt ? Date.parse(intent.nextAttemptAt) : Number.NaN;
        if (Number.isFinite(rawDue) && rawDue >= next) {
          canStopEarly = true;
          break;
        }
      }
    }
    if (canStopEarly || batch.length < SLACK_ENROLLMENT_SCAN_BATCH_SIZE) break;
    const last = batch[batch.length - 1]!;
    const lastOrderKey = readRowIntent(last)?.nextAttemptAt ?? "";
    if (cursor && cursor.orderKey === lastOrderKey && cursor.id === last.id) break;
    cursor = { orderKey: lastOrderKey, id: last.id };
  }
  if (ranOne) {
    let nextCursor: { orderKey: string; id: string } | undefined;
    for (;;) {
      const cursorCondition = nextCursor
        ? or(
            sql`${order} > ${nextCursor.orderKey}`,
            and(sql`${order} = ${nextCursor.orderKey}`, gt(chatEndpoints.id, nextCursor.id)),
          )
        : undefined;
      const remaining = await db
        .select({
          id: chatEndpoints.id,
          companyId: chatEndpoints.companyId,
          slackCloudIntent: sql<Intent | null>`${chatEndpoints.setup}->'slackCloudIntent'`,
        })
        .from(chatEndpoints)
        .where(and(scheduled, cursorCondition))
        .orderBy(order, chatEndpoints.id)
        .limit(SLACK_ENROLLMENT_SCAN_BATCH_SIZE);
      if (remaining.length === 0) break;
      await preloadCompanyResolutions(remaining.map((row) => row.companyId));
      let foundFinite = false;
      for (const row of remaining) {
        const resolution = companyResolutions.get(row.companyId) ?? { identity: legacyIdentity, transientFailure: false };
        const evaluated = deadline(readRowIntent(row), resolution);
        if (Number.isFinite(evaluated.dueAt)) {
          next = Math.min(next, evaluated.dueAt);
          foundFinite = true;
          if (readRowIntent(row)?.nextAttemptAt !== null) break;
        }
      }
      if (foundFinite || remaining.length < SLACK_ENROLLMENT_SCAN_BATCH_SIZE) break;
      const last = remaining[remaining.length - 1]!;
      const lastOrderKey = readRowIntent(last)?.nextAttemptAt ?? "";
      if (nextCursor && nextCursor.orderKey === lastOrderKey && nextCursor.id === last.id) break;
      nextCursor = { orderKey: lastOrderKey, id: last.id };
    }
  }
  return Number.isFinite(next) ? next : null;
}

export function createSlackCloudEnrollment(db: Db, options: {
  resolveCredentials: ReturnType<typeof createChatCredentials>["resolveCredentials"];
  runtimeGeneration(setup: InternalSetupState): number;
  connector?: Pick<PaperclipCloudConnector, "slackEventsAvailable" | "slackEventEnrollment">;
  workerManager?: PluginWorkerManager | null;
  env?: NodeJS.ProcessEnv;
  onCommitted?(tx: Parameters<Parameters<Db["transaction"]>[0]>[0], values: { endpointId: string; active: boolean; subject: string; instanceId: string; environment: import("../../paperclip-cloud-connector.js").PaperclipCloudConnectorEnvironment }): Promise<void>;
}) {
  return async (endpointId: string, _actorUserId: string | null | undefined, lease: CredentialMutationLeaseGuard) => {
    const [current] = await db.select({ endpoint: chatEndpoints, connection: toolConnections }).from(chatEndpoints)
      .innerJoin(toolConnections, and(eq(toolConnections.id, chatEndpoints.connectionId), eq(toolConnections.companyId, chatEndpoints.companyId)))
      .where(eq(chatEndpoints.id, endpointId)).limit(1);
    if (!current || current.endpoint.provider !== "slack") return;
    const endpoint = current.endpoint, setup = endpoint.setup as InternalSetupState, intent = setup.slackCloudIntent;
    if (!intent) return;
    const pluginBroker = options.connector
      ? null
      : await resolveCompanyWebhookBrokerConnector(db, intent.companyId, {
          channel: "slack-events",
          method: "runChannelBrokerOperation",
          requireOperatorTrusted: true,
          workerManager: options.workerManager,
          env: options.env,
        });
    const pluginIdentity = (() => {
      try {
        return pluginBroker?.instanceIdentity() ?? null;
      } catch {
        return null;
      }
    })();
    const activePluginBroker = pluginBroker && pluginIdentity ? pluginBroker : null;
    const config = activePluginBroker ? null : paperclipCloudConnectorConfigFromEnv(options.env);
    const connectorIdentity = pluginIdentity ?? (config ? { instanceId: config.instanceId, environment: config.environment } : null);
    if (!connectorIdentity) return;
    const identity = { companyId: intent.companyId, endpointId: intent.endpointId, publicId: intent.publicId,
      connectionId: intent.connectionId, runtimeGeneration: intent.runtimeGeneration };
    const active = slackCloudEnrollmentIsActive(endpoint, current.connection);
    if (identity.companyId !== endpoint.companyId || identity.endpointId !== endpoint.id || identity.publicId !== endpoint.publicId
      || identity.connectionId !== endpoint.connectionId || identity.runtimeGeneration !== options.runtimeGeneration(setup) || intent.active !== active) {
      await db.transaction(async tx => {
        await lease.assertOwned(tx);
        await notifyDeliveryWork(tx, DELIVERY_QUEUES.connectionEvents);
        await notifyChatPublicationWork(tx);
        const updated = await tx.update(chatEndpoints).set({
          setup: sql`jsonb_set(${chatEndpoints.setup}, '{slackCloudIntent}', ${JSON.stringify({ ...intent, nextAttemptAt: null, failureCode: "intent_authority_changed" })}::jsonb)`,
          lastError: "Slack Cloud event registration requires attention",
        }).where(and(eq(chatEndpoints.id, endpoint.id), eq(chatEndpoints.companyId, endpoint.companyId), sql`${chatEndpoints.setup}->'slackCloudIntent'->>'id'=${intent.id}`)).returning({ id: chatEndpoints.id });
        if (updated.length === 1) await clearWaitingSlackFormPublicationDeadlines(tx, { companyId: endpoint.companyId, id: endpoint.id });
        await lease.assertOwned(tx);
      });
      logger.warn({ endpointId, reason: "intent_authority_changed" }, "Slack enrollment responsibility retained");
      return;
    }
    const connector = options.connector ?? activePluginBroker ?? (config ? createPaperclipCloudConnector({ config }) : null);
    if (!connector) return;
    const commit = async (change: { receipt?: Record<string, unknown>; failure?: string; attention?: boolean; retryAt?: number }) => db.transaction(async tx => {
      await lease.assertOwned(tx);
      const next = change.failure ? { ...intent, attempts: Math.min(intent.attempts + 1, 1_000_000), failureCode: change.failure,
        nextAttemptAt: change.attention ? null : new Date(Math.max(Date.now() + Math.min(300_000, 5_000 * 2 ** Math.min(intent.attempts, 6)), change.retryAt ?? 0)).toISOString() } : null;
      const field = intent.active ? "slackCloudEvents" : "slackCloudRetiredGeneration";
      const enrolled = intent.active ? { version: 1, bindingId: change.receipt?.bindingId, runtimeGeneration: intent.runtimeGeneration, teamId: intent.teamId, appId: intent.appId } : intent.runtimeGeneration;
      const wakePublications = Boolean(change.attention || (change.receipt && (!intent.active || !options.onCommitted)));
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.connectionEvents);
      if (wakePublications) await notifyChatPublicationWork(tx);
      const updated = await tx.update(chatEndpoints).set({
        lastError: change.attention ? "Slack Cloud event registration requires attention" : change.receipt
          ? sql`case when ${chatEndpoints.lastError} = 'Slack Cloud event registration requires attention' then null else ${chatEndpoints.lastError} end` : sql`${chatEndpoints.lastError}`,
        setup: next
        ? sql`jsonb_set(${chatEndpoints.setup}, '{slackCloudIntent}', ${JSON.stringify(next)}::jsonb)`
        : sql`jsonb_set(jsonb_set(jsonb_set(${chatEndpoints.setup} - 'slackCloudIntent' - 'slackCloudRetiredGeneration', ARRAY[${field}], ${JSON.stringify(enrolled)}::jsonb), '{slackCloudInstanceId}', ${JSON.stringify(intent.instanceId)}::jsonb), '{slackCloudSubject}', ${JSON.stringify(intent.subject)}::jsonb)` })
        .where(and(eq(chatEndpoints.id, endpointId), eq(chatEndpoints.companyId, endpoint.companyId),
          sql`${chatEndpoints.setup}->'slackCloudIntent'->>'id'=${intent.id}`,
          sql`coalesce((${chatEndpoints.setup}->>'runtimeGeneration')::integer,0)=${intent.runtimeGeneration}`)).returning({ id: chatEndpoints.id });
      if (updated.length !== 1) throw new Error("Slack configuration changed before event enrollment committed");
      if (change.receipt) await options.onCommitted?.(tx, { endpointId, active: intent.active, subject: intent.subject, instanceId: intent.instanceId, environment: connectorIdentity.environment });
      if (wakePublications) await clearWaitingSlackFormPublicationDeadlines(tx, { companyId: endpoint.companyId, id: endpointId });
      await lease.assertOwned(tx);
    });
    try {
      await lease.assertOwned();
      if (connectorIdentity.instanceId !== intent.instanceId) { await commit({ failure: "instance_authority_changed", attention: true }); return; }
      if (!await connector.slackEventsAvailable()) { await commit({ failure: "unsupported_capability" }); return; }
      const signingSecret = intent.active ? await resolveSlackCloudSigningSecret(options.resolveCredentials, endpoint, db, ["signingSecret"]) : undefined;
      const receipt = await connector.slackEventEnrollment({ subject: intent.subject, companyId: intent.companyId,
        enrollment: { active: intent.active, ...identity, ...(intent.active ? { teamId: intent.teamId, appId: intent.appId, signingSecret: signingSecret! } : {}) } });
      if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) throw new SlackEnrollmentFailure("receipt_unconfirmed");
      const value = receipt as Record<string, unknown>;
      if (value.version !== 1 || value.instanceId !== intent.instanceId || Object.entries(identity).some(([key, expected]) => value[key] !== expected)
        || (intent.active && (value.teamId !== intent.teamId || value.appId !== intent.appId || typeof value.bindingId !== "string" || !/^slack-event:[a-f0-9]{64}$/.test(value.bindingId))))
        throw new SlackEnrollmentFailure("receipt_identity_changed");
      await commit({ receipt: value });
    } catch (error) {
      const conflict = error instanceof PaperclipCloudConnectorError && error.status === 409
        && ["SLACK_ENROLLMENT_GENERATION_CHANGED", "SLACK_ENROLLMENT_IDENTITY_CHANGED", "SLACK_ENROLLMENT_CHANGED", "SLACK_ENROLLMENT_UNSETTLED"].includes(error.brokerReason ?? "");
      const credentialAttention = error instanceof SlackCloudReceiptError && error.code === "signing_credential_unavailable" && error.disposition === "attention";
      const attention = credentialAttention || error instanceof SlackEnrollmentFailure || conflict || (error instanceof PaperclipCloudConnectorError && [400, 401, 403].includes(error.status ?? 0));
      const code = credentialAttention ? "signing_credential_unavailable" : error instanceof SlackEnrollmentFailure ? error.code : attention ? "authority_required"
        : error instanceof PaperclipCloudConnectorError && error.brokerReason === "SLACK_ENROLLMENT_DISABLED" ? "enrollment_disabled" : "broker_unavailable";
      await commit({ failure: code, attention, retryAt: error instanceof PaperclipCloudConnectorError ? error.retryAt : undefined });
      logger.warn({ endpointId, reason: code }, "Slack enrollment responsibility retained");
    }
  };
}
