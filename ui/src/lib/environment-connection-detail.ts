import type { Environment, JsonSchema } from "@paperclipai/shared";

const AZURE_FOUNDRY_CONNECTION_HIDDEN_SECRET_KEYS = new Set([
  "clientSecret",
  "apiKey",
]);

const AZURE_FOUNDRY_CONNECTION_READONLY_KEYS = new Set([
  "connectionId",
  "projectEndpoint",
  "authMode",
  "tenantId",
  "clientId",
  "aksResourceId",
  "blobContainerUrl",
]);

const AZURE_FOUNDRY_CONNECTION_OWNED_KEYS = [
  "connectionId",
  "projectEndpoint",
  "authMode",
  "tenantId",
  "clientId",
  "clientSecret",
  "apiKey",
  "aksResourceId",
  "blobContainerUrl",
] as const;

export interface AzureFoundrySavedConnectionSummary {
  projectEndpoint: string;
  authMode: string;
  tenantId?: string | null;
  clientId?: string | null;
  aksResourceId?: string | null;
  blobAccountUrl?: string | null;
  blobContainer?: string | null;
}

export function hasLinkedAzureFoundryConnection(
  provider: string,
  sandboxConfig: Record<string, unknown> | null | undefined,
): boolean {
  return (
    provider === "azure-foundry" &&
    typeof sandboxConfig?.connectionId === "string" &&
    sandboxConfig.connectionId.trim().length > 0
  );
}

/**
 * When a Saved Microsoft Foundry Connection (`connectionId`) is selected on an
 * `azure-foundry` environment, the linked connection owns the Entra client secret
 * or API key and resolves it at runtime. Hide redundant `clientSecret` / `apiKey`
 * secret pickers and mark connection-derived metadata fields read-only.
 */
export function buildEffectiveSandboxConfigSchema(
  provider: string,
  schema: JsonSchema | null,
  sandboxConfig: Record<string, unknown> | null | undefined,
): JsonSchema | null {
  if (!schema || !hasLinkedAzureFoundryConnection(provider, sandboxConfig)) {
    return schema;
  }
  const rawProps =
    schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, Record<string, unknown>>)
      : null;
  if (!rawProps) return schema;

  const nextProps: Record<string, Record<string, unknown>> = {};
  for (const [key, propSchema] of Object.entries(rawProps)) {
    if (AZURE_FOUNDRY_CONNECTION_HIDDEN_SECRET_KEYS.has(key)) {
      continue;
    }
    if (
      AZURE_FOUNDRY_CONNECTION_READONLY_KEYS.has(key) &&
      propSchema &&
      typeof propSchema === "object" &&
      !Array.isArray(propSchema)
    ) {
      nextProps[key] = { ...propSchema, readOnly: true };
    } else {
      nextProps[key] = propSchema;
    }
  }

  const nextSchema: Record<string, unknown> = {
    ...schema,
    properties: nextProps,
  };
  if (Array.isArray(schema.required)) {
    nextSchema.required = schema.required.filter(
      (reqKey) =>
        typeof reqKey !== "string" ||
        !AZURE_FOUNDRY_CONNECTION_HIDDEN_SECRET_KEYS.has(reqKey),
    );
  }
  return nextSchema as JsonSchema;
}

export function applyAzureFoundrySavedConnectionSelection(
  currentSandboxConfig: Record<string, unknown>,
  nextConnectionId: string,
  matchedConnection?: AzureFoundrySavedConnectionSummary | null,
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = { ...currentSandboxConfig };
  for (const ownedKey of AZURE_FOUNDRY_CONNECTION_OWNED_KEYS) {
    delete cleaned[ownedKey];
  }

  const trimmedId = nextConnectionId.trim();
  if (!trimmedId) {
    return {
      ...cleaned,
      authMode: "entra_service_principal",
    };
  }

  return {
    ...cleaned,
    connectionId: trimmedId,
    ...(matchedConnection
      ? {
          projectEndpoint: matchedConnection.projectEndpoint,
          authMode: matchedConnection.authMode,
          ...(matchedConnection.tenantId ? { tenantId: matchedConnection.tenantId } : {}),
          ...(matchedConnection.clientId ? { clientId: matchedConnection.clientId } : {}),
          ...(matchedConnection.aksResourceId ? { aksResourceId: matchedConnection.aksResourceId } : {}),
          ...(matchedConnection.blobAccountUrl && matchedConnection.blobContainer
            ? {
                blobContainerUrl: `${matchedConnection.blobAccountUrl.replace(/\/+$/, "")}/${matchedConnection.blobContainer.replace(/^\/+/, "")}`,
              }
            : {}),
        }
      : {}),
  };
}

export interface AzureFoundryTopologyInfo {
  mode: "computer" | "sandbox";
  modeLabel: string;
  isByoAks: boolean;
  badge: string;
  hostedAgentName: string;
}

export function describeAzureFoundryConfig(
  config: Record<string, unknown> | null | undefined,
): AzureFoundryTopologyInfo {
  const raw = config ?? {};
  const mode = raw.mode === "sandbox" ? "sandbox" : "computer";
  const aksResourceId =
    typeof raw.aksResourceId === "string" ? raw.aksResourceId.trim() : "";
  const isByoAks = aksResourceId.length > 0;
  const hostedAgentName =
    typeof raw.hostedAgentName === "string" && raw.hostedAgentName.trim().length > 0
      ? raw.hostedAgentName.trim()
      : "paperclip-foundry-runner";
  return {
    mode,
    modeLabel: mode === "sandbox" ? "Azure Foundry Sandbox" : "Azure Foundry Computer",
    isByoAks,
    badge: isByoAks
      ? "Running on your AKS cluster (KataVmIsolation)"
      : "Serverless Foundry Managed MicroVMs",
    hostedAgentName,
  };
}

export function environmentConnectionDetail(
  environment: Pick<Environment, "driver" | "config">,
): string | null {
  if (environment.driver === "ssh") {
    const host = typeof environment.config.host === "string" ? environment.config.host : "SSH host";
    const username = typeof environment.config.username === "string" ? environment.config.username : "user";
    return `${host} · ${username}`;
  }
  if (environment.driver === "sandbox" && environment.config.provider === "azure-foundry") {
    const info = describeAzureFoundryConfig(environment.config);
    return `${info.modeLabel} · ${info.hostedAgentName} · ${info.badge}`;
  }
  return null;
}
