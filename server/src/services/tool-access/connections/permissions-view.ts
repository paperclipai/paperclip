import { asc, desc, eq } from "drizzle-orm";
import { toolConnectionInstalls, toolConnections, type Db } from "@paperclipai/db";
import {
  connectionPurposeTransportSchema,
  connectionSourceSlug,
  isRetiredComposioConnection,
  type ToolConnection,
  type ToolConnectionInstall,
} from "@paperclipai/shared";
import { pluginAppCatalogFor } from "../../plugin-app-catalog.js";
import { toConnectionInstall } from "./projection.js";

/**
 * Narrow projection of `ToolConnection` for `GET /tools/connections?view=permissions`.
 *
 * Carries only the fields read by `AgentToolsTab` and `AgentAllowedConnectors`
 * (plus `createdByUserId` for draft-owner visibility filtering), omitting heavy
 * and sensitive fields (`agentInstructions`, `externalCredential`, `credentialRefs`,
 * `credentialSecretRefs`, `healthMessage`, `lastError`, `lastUsedAt`, and
 * unrelated `config`/`transportConfig` keys).
 */
export type ToolConnectionPermissionsView = Pick<
  ToolConnection,
  | "id"
  | "companyId"
  | "applicationId"
  | "name"
  | "uid"
  | "connectionKind"
  | "connectionPurpose"
  | "ownership"
  | "transport"
  | "authKind"
  | "credentialSource"
  | "credentialPolicy"
  | "status"
  | "enabled"
  | "healthStatus"
  | "config"
  | "transportConfig"
  | "createdByUserId"
  | "installs"
>;

type PermissionsViewRow = {
  id: typeof toolConnections.$inferSelect["id"];
  companyId: typeof toolConnections.$inferSelect["companyId"];
  applicationId: typeof toolConnections.$inferSelect["applicationId"];
  name: typeof toolConnections.$inferSelect["name"];
  uid: typeof toolConnections.$inferSelect["uid"];
  connectionKind: typeof toolConnections.$inferSelect["connectionKind"];
  connectionPurpose: typeof toolConnections.$inferSelect["connectionPurpose"];
  ownership: typeof toolConnections.$inferSelect["ownership"];
  transport: typeof toolConnections.$inferSelect["transport"];
  authKind: typeof toolConnections.$inferSelect["authKind"];
  credentialSource: typeof toolConnections.$inferSelect["credentialSource"];
  credentialPolicy: typeof toolConnections.$inferSelect["credentialPolicy"];
  status: typeof toolConnections.$inferSelect["status"];
  enabled: typeof toolConnections.$inferSelect["enabled"];
  healthStatus: typeof toolConnections.$inferSelect["healthStatus"];
  config: typeof toolConnections.$inferSelect["config"];
  transportConfig: typeof toolConnections.$inferSelect["transportConfig"];
  createdByUserId: typeof toolConnections.$inferSelect["createdByUserId"];
};

function pickSourceTemplateKey(raw: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const key = raw?.sourceTemplateKey;
  return typeof key === "string" && key.length > 0 ? { sourceTemplateKey: key } : {};
}

export function toPermissionsViewConnection(
  row: PermissionsViewRow,
  installs: ToolConnectionInstall[],
): ToolConnectionPermissionsView {
  connectionPurposeTransportSchema.parse(row);
  const retired = isRetiredComposioConnection(row);
  return {
    id: row.id,
    companyId: row.companyId,
    applicationId: row.applicationId,
    name: row.name,
    uid: row.uid,
    connectionKind: row.connectionKind,
    connectionPurpose: row.connectionPurpose,
    ownership: row.ownership,
    transport: row.transport,
    authKind: row.authKind,
    credentialSource: row.credentialSource,
    credentialPolicy: row.credentialPolicy,
    status: row.status,
    enabled: row.enabled && !retired,
    healthStatus: retired ? "error" : row.healthStatus,
    config: pickSourceTemplateKey(row.config),
    transportConfig: pickSourceTemplateKey(row.transportConfig),
    createdByUserId: row.createdByUserId,
    installs,
  };
}

/**
 * Loads the slim permissions view of a company's connections without scanning
 * `tool_call_events` or `connection_grants`, while preserving plugin-availability
 * filtering, exact `total` count for `hiddenCount`, and per-connection installs.
 */
export async function listConnectionsPermissionsSnapshot(
  db: Db,
  companyId: string,
): Promise<{ connections: ToolConnectionPermissionsView[]; total: number }> {
  const allRows = await db
    .select({
      id: toolConnections.id,
      companyId: toolConnections.companyId,
      applicationId: toolConnections.applicationId,
      name: toolConnections.name,
      uid: toolConnections.uid,
      connectionKind: toolConnections.connectionKind,
      connectionPurpose: toolConnections.connectionPurpose,
      ownership: toolConnections.ownership,
      transport: toolConnections.transport,
      authKind: toolConnections.authKind,
      credentialSource: toolConnections.credentialSource,
      credentialPolicy: toolConnections.credentialPolicy,
      status: toolConnections.status,
      enabled: toolConnections.enabled,
      healthStatus: toolConnections.healthStatus,
      config: toolConnections.config,
      transportConfig: toolConnections.transportConfig,
      createdByUserId: toolConnections.createdByUserId,
    })
    .from(toolConnections)
    .where(eq(toolConnections.companyId, companyId))
    .orderBy(desc(toolConnections.updatedAt));

  const total = allRows.length;
  const pluginApps = await pluginAppCatalogFor(db, allRows);
  const rows = allRows.filter((row) => pluginApps.isAvailable(connectionSourceSlug(row)));
  if (rows.length === 0) return { connections: [], total };

  const installRows = await db
    .select()
    .from(toolConnectionInstalls)
    .where(eq(toolConnectionInstalls.companyId, companyId))
    .orderBy(
      asc(toolConnectionInstalls.targetType),
      asc(toolConnectionInstalls.targetId),
    );

  const installsByConnection = new Map<string, ToolConnectionInstall[]>();
  for (const row of installRows) {
    const installs = installsByConnection.get(row.connectionId) ?? [];
    installs.push(toConnectionInstall(row));
    installsByConnection.set(row.connectionId, installs);
  }

  return {
    connections: rows.map((row) =>
      toPermissionsViewConnection(row, installsByConnection.get(row.id) ?? []),
    ),
    total,
  };
}
