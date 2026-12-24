import { lockSubscription } from "./plugin-availability-subscriptions.js";
import { and, eq, isNull } from "drizzle-orm";
import {
  pluginAvailabilityNotifications as notices,
  withDedicatedDbConnection,
  type Db,
} from "@paperclipai/db";
import { appSupportsCatalogSetup, APP_STORE_DEFINITIONS, CONNECTABLE_APP_DEFINITIONS, isConnectorFeatureEnabled } from "@paperclipai/shared";
import { AGGREGATOR_APP_CATALOG, aggregatorAppIdentity } from "@paperclipai/shared/aggregator-app-catalog";
import { instanceSettingsService } from "./instance-settings.js";
import { loadPluginAppCatalog } from "./plugin-app-catalog.js";
import { aiConnectionRouterService } from "./ai-connection-router.js";
import { aiProviderPluginService } from "./ai-provider-plugin.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";

export interface PluginNotice { issueId: string; pluginName: string; email: string }

export type PluginAvailabilityTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface PluginAvailabilityOptions {
  pluginWorkerManager?: PluginWorkerManager;
}

export async function availablePluginNames(db: Db, options?: PluginAvailabilityOptions) {
  const settings = await instanceSettingsService(db).getExperimental();
  const native = APP_STORE_DEFINITIONS.filter(app => isConnectorFeatureEnabled(app, settings)
    // Match Browse's channel exceptions and keep dual-purpose tool integrations visible.
    && (["agentmail", "github", "github-code-review-bot", "speko"].includes(app.slug)
      || !app.methods.some(method => method.purpose === "channel")
      || app.methods.some(method => method.purpose === "channel" && (
        method.provider === "microsoft-teams" ? settings.enableMicrosoftTeamsBot : settings.enableChatConnectors
      ))
      || appSupportsCatalogSetup({
        ...app,
        methods: app.methods.filter(method => method.purpose !== "channel" && method.transport !== "chat_sdk"),
      })));
  const plugins = await loadPluginAppCatalog(db);
  const routers = await aiConnectionRouterService(db).catalog();
  const aiProviders = await aiProviderPluginService(db, options?.pluginWorkerManager).catalog();
  const names = new Map<string, string>();
  for (const entry of [...native, ...plugins.definitions, ...routers, ...aiProviders]) {
    if (entry.availability?.available === false) continue;
    for (const alias of [entry.name, entry.slug]) names.set(alias.toLowerCase(), entry.name);
  }
  const hiddenNative = new Set(CONNECTABLE_APP_DEFINITIONS.filter(app => !names.has(app.slug.toLowerCase()))
    .flatMap(app => [app.name, app.slug].map(aggregatorAppIdentity)));
  for (const entry of AGGREGATOR_APP_CATALOG) {
    if ([entry.name, entry.slug, ...entry.aliases].some(alias => hiddenNative.has(aggregatorAppIdentity(alias)))) continue;
    for (const alias of [entry.name, entry.slug, ...entry.aliases]) names.set(alias.toLowerCase(), entry.name);
  }
  return names;
}

export async function deliverAvailablePluginNotifications(
  db: Db,
  companyId: string,
  send: (notice: PluginNotice, tx: PluginAvailabilityTransaction) => Promise<void>,
  options?: PluginAvailabilityOptions,
) {
  const pending = and(eq(notices.companyId, companyId), isNull(notices.sentAt));
  const rows = await db.select({ issueId: notices.issueId, pluginName: notices.pluginName, email: notices.email }).from(notices).where(pending);
  if (!rows.length) return;
  const names = await availablePluginNames(db, options);
  const errors: unknown[] = [];
  for (const row of rows) {
    const pluginName = names.get(row.pluginName.trim().toLowerCase());
    if (!pluginName) continue;
    try {
      // Run each locking transaction on a dedicated connection so host RPCs
      // (such as ctx.config.get()) invoked by a notifier plugin can query the
      // main pool even when maxConnections is 1.
      await withDedicatedDbConnection(db, connection => connection.transaction(async tx => {
        const group = await lockSubscription(tx, companyId, row.email, row.pluginName);
        const condition = and(pending, eq(notices.issueId, row.issueId));
        const [notice] = await tx.select().from(notices).where(condition).for("update", { skipLocked: true });
        if (!notice) return;
        await send({ issueId: notice.deliveryKey, email: notice.email, pluginName }, tx);
        await tx.update(notices).set({ sentAt: new Date() }).where(and(group, isNull(notices.sentAt)));
      }));
    } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Plugin availability delivery failed");
}
