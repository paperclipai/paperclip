import { and, eq, inArray, ne } from "drizzle-orm";
import { toolApplications, toolConnections, type Db } from "@paperclipai/db";
import { CONNECTABLE_APP_DEFINITIONS, connectionSourceSlug, isPluginAppSlug, type AppDefinition } from "@paperclipai/shared";
import {
  ADDRESS_CHANGED_MESSAGE, appFromApplication, connectionsHoldingSecret, credentialDestinations, matchesApp, recordDestinations, sameDestinations,
} from "./connection-credential-destination.js";
import { writeToolConnectionHealthChange } from "./tool-connection-health-notifications.js";

type Connection = typeof toolConnections.$inferSelect;

export async function recordExistingCredentialDestinations(db: Db): Promise<CredentialDestinationSummary> {
  const rows = await db.select({
    connection: toolConnections,
    application: { key: toolApplications.applicationKey, metadata: toolApplications.metadata },
  }).from(toolConnections).leftJoin(toolApplications, and(
    eq(toolApplications.id, toolConnections.applicationId), eq(toolApplications.companyId, toolConnections.companyId),
  )).where(and(ne(toolConnections.status, "archived"), inArray(toolConnections.transport, ["mcp_remote", "rest_api"])));
  const found = rows.map(({ connection, application }) => {
    const app = appFromApplication(application, connection);
    return { connection, app, outcome: startupOutcome(connection, app) };
  });
  const moved = found.filter(({ outcome }) => outcome === "moved" || outcome === "differs").map(({ connection }) => connection);
  const withCredential = await connectionsHoldingSecret(db, moved);

  const summary: CredentialDestinationSummary = { recorded: 0, alreadyRecorded: 0, skipped: 0, needAttention: 0, skippedByReason: {} };
  const skip = (reason: SkipReason, connection: Connection, app: AppDefinition | null) => {
    const byApp = summary.skippedByReason[reason] ??= {};
    const type = appType(connection, app);
    summary.skipped += 1;
    byApp[type] = (byApp[type] ?? 0) + 1;
  };
  await inBatches(found, async ({ connection, app, outcome }) => {
    const holdsCredential = withCredential.has(connection.id);
    if (outcome === "record") {
      if (await recordDestinations(db, connection, credentialDestinations(connection.config))) summary.recorded += 1;
      else skip("changed_during_startup", connection, app);
    } else if (outcome === "no_address") {
      skip("no_address", connection, app);
    } else if (outcome === "differs") {
      skip(holdsCredential ? "address_differs_from_catalog" : "address_differs_without_credential", connection, app);
    } else {
      summary.alreadyRecorded += 1;
    }
    if (holdsCredential && await needsAttentionForAddress(db, connection)) summary.needAttention += 1;
  });
  return summary;
}

const STARTUP_WRITES = 10;

async function inBatches<T>(items: T[], run: (item: T) => Promise<void>): Promise<void> {
  for (let start = 0; start < items.length; start += STARTUP_WRITES) {
    await Promise.all(items.slice(start, start + STARTUP_WRITES).map(run));
  }
}

function startupOutcome(connection: Connection, app: AppDefinition | null): "recorded" | "moved" | "no_address" | "record" | "differs" {
  const current = credentialDestinations(connection.config);
  if (connection.credentialDestinations) return sameDestinations(connection.credentialDestinations, current) ? "recorded" : "moved";
  if (Object.keys(current).length === 0) return "no_address";
  return matchesApp(app, connection) ? "record" : "differs";
}

type SkipReason = "no_address" | "changed_during_startup" | "address_differs_from_catalog" | "address_differs_without_credential";

export interface CredentialDestinationSummary {
  recorded: number;
  alreadyRecorded: number;
  skipped: number;
  needAttention: number;
  skippedByReason: Partial<Record<SkipReason, Record<string, number>>>;
}

function appType(connection: Connection, app: AppDefinition | null): string {
  if (isPluginAppSlug(connectionSourceSlug(connection))) return "plugin";
  if (!app) return "custom";
  return CONNECTABLE_APP_DEFINITIONS.some(({ slug }) => slug === app.slug) ? app.slug : "plugin";
}

async function needsAttentionForAddress(db: Db, connection: Connection): Promise<boolean> {
  if (connection.status !== "active") return false;
  if (connection.healthStatus === "error" && connection.healthMessage === ADDRESS_CHANGED_MESSAGE) return true;
  const checkedAt = new Date();
  const updated = await writeToolConnectionHealthChange(db, connection, (tx) => tx.update(toolConnections).set({
    healthStatus: "error",
    healthMessage: ADDRESS_CHANGED_MESSAGE,
    healthCheckedAt: checkedAt,
    lastHealthAt: checkedAt,
    lastError: ADDRESS_CHANGED_MESSAGE,
    updatedAt: checkedAt,
  }).where(and(
    eq(toolConnections.id, connection.id), eq(toolConnections.companyId, connection.companyId),
    eq(toolConnections.status, "active"), eq(toolConnections.config, connection.config),
  )).returning({ id: toolConnections.id }));
  return updated.length > 0;
}
