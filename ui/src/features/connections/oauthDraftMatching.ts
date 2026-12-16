import {
  connectionMethodUsesManagedConnector,
  type ConnectionMethodDef,
  type ToolApplication,
  type ToolConnection,
} from "@paperclipai/shared";

function appSourceSlug(application: ToolApplication): string | null {
  const metadata = application.metadata;
  if (!metadata) return null;
  const source = metadata.sourceTemplateKey ?? metadata.galleryKey;
  return typeof source === "string" ? source : null;
}

function connectionSourceSlug(connection: ToolConnection): string | null {
  const source = connection.config?.sourceTemplateKey ?? connection.transportConfig.sourceTemplateKey;
  return typeof source === "string" ? source : null;
}

function readConnectionString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readConnectionRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function oauthConnectionMatchesMethod(
  connection: Pick<ToolConnection, "authKind" | "ownership" | "config" | "transportConfig">,
  method: ConnectionMethodDef | null | undefined,
): boolean {
  if (connection.authKind !== "oauth") return false;
  if (!method) return true;
  if (method.auth !== "oauth") return false;
  const storedMethodKey = readConnectionString(
    connection.config?.connectionMethodKey ?? connection.transportConfig?.connectionMethodKey,
  );
  if (storedMethodKey && storedMethodKey !== method.key) return false;
  const storedOAuth = readConnectionRecord(connection.config?.oauth)
    ?? readConnectionRecord(connection.transportConfig?.oauth);
  const storedStrategy = readConnectionString(storedOAuth?.strategy);
  const storedConnectorProfile = readConnectionString(storedOAuth?.connectorProfile);
  const storedRegistrationSource = readConnectionString(storedOAuth?.clientRegistrationSource);
  const methodUsesManaged = connectionMethodUsesManagedConnector(method);
  const connectionUsesManaged = connection.ownership === "platform_shared"
    || storedStrategy === "paperclip_cloud_connector"
    || storedStrategy === "paperclip_id_connector"
    || Boolean(storedConnectorProfile);
  if (methodUsesManaged !== connectionUsesManaged) return false;
  if (
    methodUsesManaged
    && method.connectorProfile
    && storedConnectorProfile
    && storedConnectorProfile !== method.connectorProfile
  ) {
    return false;
  }
  if (storedRegistrationSource === "manual" && !method.ownershipModes.includes("customer")) {
    return false;
  }
  if (
    (connection.ownership === "dcr" || storedRegistrationSource === "dcr")
    && !method.ownershipModes.includes("dcr")
  ) {
    return false;
  }
  return true;
}

export function reusableOAuthConnection(
  sourceSlug: string | null,
  applications: ToolApplication[],
  connections: ToolConnection[],
  options: { applicationId?: string; draftOnly?: boolean; method?: ConnectionMethodDef | null } = {},
): ToolConnection | null {
  if (!sourceSlug || options.method === null) return null;
  const matchingApplicationIds = new Set(
    applications
      .filter((application) =>
        application.status !== "archived" &&
        appSourceSlug(application) === sourceSlug &&
        (!options.applicationId || application.id === options.applicationId)
      )
      .map((application) => application.id),
  );
  return connections.find((connection) => {
    const matchesApplication = options.applicationId
      ? connection.applicationId === options.applicationId
      : matchingApplicationIds.has(connection.applicationId) || connectionSourceSlug(connection) === sourceSlug;
    return connection.status !== "archived" &&
      (!options.draftOnly || connection.status === "draft") &&
      oauthConnectionMatchesMethod(connection, options.method) &&
      matchesApplication;
  }) ?? null;
}
