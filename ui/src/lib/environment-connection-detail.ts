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

const AWS_AGENTCORE_CONNECTION_HIDDEN_SECRET_KEYS = new Set([
  "accessKeyId",
  "secretAccessKey",
  "sessionToken",
  "bearerToken",
]);

const AWS_AGENTCORE_CONNECTION_READONLY_KEYS = new Set([
  "connectionId",
  "region",
  "authMode",
  "eksClusterArn",
]);

const AWS_AGENTCORE_CONNECTION_OWNED_KEYS = [
  "connectionId",
  "region",
  "authMode",
  "accessKeyId",
  "secretAccessKey",
  "sessionToken",
  "bearerToken",
  "eksClusterArn",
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

export interface AwsAgentCoreSavedConnectionSummary {
  region: string;
  authMode: string;
  eksClusterArn?: string | null;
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

export function hasLinkedAwsAgentCoreConnection(
  provider: string,
  sandboxConfig: Record<string, unknown> | null | undefined,
): boolean {
  return (
    provider === "aws-agentcore" &&
    typeof sandboxConfig?.connectionId === "string" &&
    sandboxConfig.connectionId.trim().length > 0
  );
}

/**
 * When a Saved Microsoft Foundry or AWS Bedrock & AgentCore Connection
 * (`connectionId`) is selected on a BYOC sandbox environment, the linked
 * connection owns credentials and resolves them at runtime. Hide redundant
 * secret inputs and mark connection-derived metadata fields read-only.
 */
export function buildEffectiveSandboxConfigSchema(
  provider: string,
  schema: JsonSchema | null,
  sandboxConfig: Record<string, unknown> | null | undefined,
): JsonSchema | null {
  const isLinkedFoundry = hasLinkedAzureFoundryConnection(provider, sandboxConfig);
  const isLinkedAws = hasLinkedAwsAgentCoreConnection(provider, sandboxConfig);
  if (!schema || (!isLinkedFoundry && !isLinkedAws)) {
    return schema;
  }
  const hiddenKeys = isLinkedAws
    ? AWS_AGENTCORE_CONNECTION_HIDDEN_SECRET_KEYS
    : AZURE_FOUNDRY_CONNECTION_HIDDEN_SECRET_KEYS;
  const readOnlyKeys = isLinkedAws
    ? AWS_AGENTCORE_CONNECTION_READONLY_KEYS
    : AZURE_FOUNDRY_CONNECTION_READONLY_KEYS;

  const rawProps =
    schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, Record<string, unknown>>)
      : null;
  if (!rawProps) return schema;

  const nextProps: Record<string, Record<string, unknown>> = {};
  for (const [key, propSchema] of Object.entries(rawProps)) {
    if (hiddenKeys.has(key)) {
      continue;
    }
    if (
      readOnlyKeys.has(key) &&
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
      (reqKey) => typeof reqKey !== "string" || !hiddenKeys.has(reqKey),
    );
  }
  return nextSchema as JsonSchema;
}

/**
 * Normalizes `anyOf` secret-ref fields (such as `byoc-computer` `launcherToken`)
 * into `{ type: "string", format: "secret-ref" }` so `JsonSchemaForm` renders
 * Paperclip's `SecretBindingPicker` cleanly.
 */
export function buildEffectivePluginDriverConfigSchema(
  schema: JsonSchema | null,
): JsonSchema | null {
  if (!schema) return null;
  const rawProps =
    schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, Record<string, unknown>>)
      : null;
  if (!rawProps) return schema;

  const nextProps: Record<string, Record<string, unknown>> = {};
  for (const [key, propSchema] of Object.entries(rawProps)) {
    if (
      propSchema &&
      typeof propSchema === "object" &&
      Array.isArray(propSchema.anyOf) &&
      propSchema.anyOf.some(
        (branch) =>
          branch &&
          typeof branch === "object" &&
          (branch as Record<string, unknown>).type === "object" &&
          Boolean(
            ((branch as Record<string, unknown>).properties as Record<string, unknown> | undefined)
              ?.secretId,
          ),
      )
    ) {
      const { anyOf: _anyOf, ...rest } = propSchema;
      nextProps[key] = {
        ...rest,
        type: "string",
        format: "secret-ref",
      };
    } else {
      nextProps[key] = propSchema;
    }
  }

  return {
    ...schema,
    properties: nextProps,
  } as JsonSchema;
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

export function applyAwsAgentCoreSavedConnectionSelection(
  currentSandboxConfig: Record<string, unknown>,
  nextConnectionId: string,
  matchedConnection?: AwsAgentCoreSavedConnectionSummary | null,
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = { ...currentSandboxConfig };
  for (const ownedKey of AWS_AGENTCORE_CONNECTION_OWNED_KEYS) {
    delete cleaned[ownedKey];
  }

  const trimmedId = nextConnectionId.trim();
  if (!trimmedId) {
    return {
      ...cleaned,
      authMode: "aws_sigv4",
    };
  }

  return {
    ...cleaned,
    connectionId: trimmedId,
    authMode: "aws_sigv4",
    ...(matchedConnection
      ? {
          region: matchedConnection.region,
          ...(matchedConnection.eksClusterArn
            ? { eksClusterArn: matchedConnection.eksClusterArn }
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

export interface AwsAgentCoreTopologyInfo {
  mode: "computer" | "sandbox";
  modeLabel: string;
  isByoEks: boolean;
  badge: string;
  region: string;
}

export function describeAwsAgentCoreConfig(
  config: Record<string, unknown> | null | undefined,
): AwsAgentCoreTopologyInfo {
  const raw = config ?? {};
  const mode = raw.mode === "sandbox" ? "sandbox" : "computer";
  const eksClusterArn =
    typeof raw.eksClusterArn === "string" ? raw.eksClusterArn.trim() : "";
  const isByoEks = eksClusterArn.length > 0;
  const region =
    typeof raw.region === "string" && raw.region.trim().length > 0
      ? raw.region.trim()
      : "us-east-1";
  return {
    mode,
    modeLabel: mode === "sandbox" ? "AWS AgentCore Sandbox" : "AWS AgentCore Computer",
    isByoEks,
    badge: isByoEks
      ? "Running on your EKS cluster"
      : "Serverless AgentCore Runtime MicroVMs",
    region,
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
  if (environment.driver === "sandbox" && environment.config.provider === "aws-agentcore") {
    const info = describeAwsAgentCoreConfig(environment.config);
    return `${info.modeLabel} · ${info.region} · ${info.badge}`;
  }
  if (environment.driver === "plugin") {
    const driverKey =
      typeof environment.config.driverKey === "string" ? environment.config.driverKey : "";
    const driverConfig =
      environment.config.driverConfig &&
      typeof environment.config.driverConfig === "object" &&
      !Array.isArray(environment.config.driverConfig)
        ? (environment.config.driverConfig as Record<string, unknown>)
        : {};
    if (driverKey === "byoc-computer") {
      const launcherOrigin =
        typeof driverConfig.launcherOrigin === "string" ? driverConfig.launcherOrigin : "";
      const cloudProvider =
        typeof driverConfig.cloudProvider === "string" ? driverConfig.cloudProvider : "byoc";
      return launcherOrigin
        ? `BYOC Agent Computer (${cloudProvider}) · ${launcherOrigin}`
        : `BYOC Agent Computer (${cloudProvider})`;
    }
  }
  return null;
}
