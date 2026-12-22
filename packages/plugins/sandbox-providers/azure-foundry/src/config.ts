import { DEFAULT_AZURE_FOUNDRY_OPERATION_TIMEOUT_MS } from "./manifest.js";

export type AzureFoundryMode = "computer" | "sandbox";
export type AzureFoundryAuthMode = "entra_service_principal" | "api_key" | "launcher_token";

export interface AzureFoundryDriverConfig {
  mode: AzureFoundryMode;
  connectionId?: string;
  projectEndpoint: string;
  hostedAgentName: string;
  hostedAgentVersion?: string;
  authMode: AzureFoundryAuthMode;
  tenantId?: string;
  clientId?: string;
  clientSecret?: string;
  apiKey?: string;
  launcherSecret?: string;
  entraTokenEndpoint?: string;
  aksResourceId?: string;
  blobSnapshotEnabled: boolean;
  blobContainerUrl?: string;
  blobSasToken?: string;
  idleTimeoutSeconds: number;
  stopSessionOnTurnEnd: boolean;
  reuseLease: boolean;
  timeoutMs: number;
  runnerLifecycleMode?: "inherit" | "per_turn" | "warm";
  runnerIdleTimeoutMs?: number;
  allowLoopbackHttpForTest: boolean;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOSTED_AGENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,126}$/;
const AKS_RESOURCE_ID_PATTERN =
  /^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[A-Za-z0-9._()-]{1,90}\/providers\/Microsoft\.ContainerService\/managedClusters\/[A-Za-z0-9_-]{1,63}$/i;
const FOUNDRY_HOST_SUFFIXES = [
  ".services.ai.azure.com",
  ".cognitiveservices.azure.com",
  ".openai.azure.com",
] as const;
const BLOB_HOST_SUFFIX = ".blob.core.windows.net";

function trimString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function readInt(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]";
}

export function parseProjectEndpointUrl(
  rawUrl: string,
  allowLoopbackHttpForTest: boolean,
): {
  projectEndpoint: string;
  accountOrigin: string;
  accountName: string;
  projectName: string;
  isLoopback: boolean;
} | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback = isLoopbackHostname(hostname);
  if (isLoopback) {
    if (!allowLoopbackHttpForTest) return null;
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  } else {
    if (parsed.protocol !== "https:") return null;
    if (!FOUNDRY_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) return null;
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const match = /^\/api\/projects\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/.exec(cleanPath);
  if (!match) return null;
  const projectName = match[1]!;
  const accountName = isLoopback ? "local-foundry-test" : hostname.split(".")[0] ?? "";
  if (!accountName || !/^[a-z0-9][a-z0-9-]{0,63}$/i.test(accountName)) return null;

  const accountOrigin = `${parsed.protocol}//${parsed.host}`;
  return {
    projectEndpoint: `${accountOrigin}/api/projects/${projectName}`,
    accountOrigin,
    accountName,
    projectName,
    isLoopback,
  };
}

export function parseAzureFoundryDriverConfig(raw: Record<string, unknown>): AzureFoundryDriverConfig {
  const rawMode = trimString(raw.mode);
  const mode: AzureFoundryMode = rawMode === "sandbox" ? "sandbox" : "computer";

  const rawAuthMode = trimString(raw.authMode);
  const authMode: AzureFoundryAuthMode =
    rawAuthMode === "api_key" || rawAuthMode === "launcher_token"
      ? rawAuthMode
      : "entra_service_principal";

  const rawLifecycle = trimString(raw.runnerLifecycleMode);
  const runnerLifecycleMode =
    rawLifecycle === "inherit" || rawLifecycle === "per_turn" || rawLifecycle === "warm"
      ? rawLifecycle
      : undefined;

  return {
    mode,
    connectionId: trimString(raw.connectionId),
    projectEndpoint: trimString(raw.projectEndpoint) ?? "",
    hostedAgentName: trimString(raw.hostedAgentName) ?? "paperclip-foundry-runner",
    hostedAgentVersion: trimString(raw.hostedAgentVersion),
    authMode,
    tenantId: trimString(raw.tenantId),
    clientId: trimString(raw.clientId),
    clientSecret: trimString(raw.clientSecret),
    apiKey: trimString(raw.apiKey),
    launcherSecret: trimString(raw.launcherSecret),
    entraTokenEndpoint: trimString(raw.entraTokenEndpoint),
    aksResourceId: trimString(raw.aksResourceId),
    blobSnapshotEnabled: readBoolean(raw.blobSnapshotEnabled, true),
    blobContainerUrl: trimString(raw.blobContainerUrl),
    blobSasToken: trimString(raw.blobSasToken),
    idleTimeoutSeconds: readInt(raw.idleTimeoutSeconds, 900),
    stopSessionOnTurnEnd: readBoolean(raw.stopSessionOnTurnEnd, mode === "sandbox"),
    reuseLease: readBoolean(raw.reuseLease, mode === "computer"),
    timeoutMs: readInt(raw.timeoutMs, DEFAULT_AZURE_FOUNDRY_OPERATION_TIMEOUT_MS),
    ...(runnerLifecycleMode ? { runnerLifecycleMode } : {}),
    ...(raw.runnerIdleTimeoutMs !== undefined
      ? { runnerIdleTimeoutMs: readInt(raw.runnerIdleTimeoutMs, 300_000) }
      : {}),
    allowLoopbackHttpForTest: readBoolean(raw.allowLoopbackHttpForTest, false),
  };
}

export function validateAzureFoundryDriverConfig(config: AzureFoundryDriverConfig): string[] {
  const errors: string[] = [];

  if (config.connectionId && !UUID_PATTERN.test(config.connectionId)) {
    errors.push("connectionId must be a valid UUID.");
  }

  // Either connectionId OR explicit projectEndpoint must be present.
  if (!config.connectionId && !config.projectEndpoint) {
    errors.push("Either connectionId (linked Microsoft Foundry connection) or projectEndpoint is required.");
  }

  if (config.projectEndpoint) {
    const parsed = parseProjectEndpointUrl(config.projectEndpoint, config.allowLoopbackHttpForTest);
    if (!parsed) {
      errors.push(
        "projectEndpoint must be https://<account>.services.ai.azure.com/api/projects/<project> (or loopback HTTP when allowLoopbackHttpForTest is enabled).",
      );
    }
  }

  if (!HOSTED_AGENT_NAME_PATTERN.test(config.hostedAgentName)) {
    errors.push(
      "hostedAgentName must start with an alphanumeric character and contain only letters, digits, hyphens, or underscores (max 127 chars).",
    );
  }

  if (config.tenantId && !UUID_PATTERN.test(config.tenantId)) {
    errors.push("tenantId must be a valid Microsoft Entra tenant UUID.");
  }
  if (config.clientId && !UUID_PATTERN.test(config.clientId)) {
    errors.push("clientId must be a valid Microsoft Entra client UUID.");
  }

  // Only enforce explicit credentials when not delegating to a linked Foundry connection.
  if (!config.connectionId) {
    if (config.authMode === "entra_service_principal") {
      if (!config.tenantId) errors.push("tenantId is required for entra_service_principal authentication.");
      if (!config.clientId) errors.push("clientId is required for entra_service_principal authentication.");
    } else if (config.authMode === "api_key" && !config.apiKey) {
      errors.push("apiKey is required when authMode is api_key.");
    }
  }

  if (config.aksResourceId && !AKS_RESOURCE_ID_PATTERN.test(config.aksResourceId)) {
    errors.push(
      "aksResourceId must match /subscriptions/<subId>/resourceGroups/<rg>/providers/Microsoft.ContainerService/managedClusters/<cluster>.",
    );
  }

  if (config.blobContainerUrl) {
    let validBlob = false;
    try {
      const parsed = new URL(config.blobContainerUrl);
      const isLoopback = isLoopbackHostname(parsed.hostname);
      if (isLoopback) {
        validBlob =
          config.allowLoopbackHttpForTest &&
          (parsed.protocol === "http:" || parsed.protocol === "https:") &&
          !parsed.username &&
          !parsed.password;
      } else {
        validBlob =
          parsed.protocol === "https:" &&
          !parsed.username &&
          !parsed.password &&
          parsed.hostname.toLowerCase().endsWith(BLOB_HOST_SUFFIX);
      }
    } catch {
      validBlob = false;
    }
    if (!validBlob) {
      errors.push(
        "blobContainerUrl must be https://<account>.blob.core.windows.net/<container> (or loopback HTTP when allowLoopbackHttpForTest is enabled).",
      );
    }
  }

  if (config.idleTimeoutSeconds < 120 || config.idleTimeoutSeconds > 14_400) {
    errors.push("idleTimeoutSeconds must be between 120 and 14400 seconds.");
  }

  if (config.timeoutMs < 1_000 || config.timeoutMs > 86_400_000) {
    errors.push("timeoutMs must be between 1000 and 86400000 milliseconds.");
  }

  return errors;
}

export function describeComputeTopology(config: Pick<AzureFoundryDriverConfig, "aksResourceId">): {
  kind: "byo_aks_kata_vm" | "foundry_serverless_microvm";
  badge: string;
  clusterName: string | null;
} {
  if (config.aksResourceId) {
    const parts = config.aksResourceId.split("/");
    const clusterName = parts[parts.length - 1] ?? null;
    return {
      kind: "byo_aks_kata_vm",
      badge: "Running on your AKS cluster (KataVmIsolation)",
      clusterName,
    };
  }
  return {
    kind: "foundry_serverless_microvm",
    badge: "Serverless Foundry Managed MicroVMs",
    clusterName: null,
  };
}
