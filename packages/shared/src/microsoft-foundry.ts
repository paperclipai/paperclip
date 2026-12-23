import { z } from "zod";

export const MICROSOFT_FOUNDRY_PROTOCOLS = ["responses", "a2a"] as const;
export type MicrosoftFoundryProtocol = (typeof MICROSOFT_FOUNDRY_PROTOCOLS)[number];

export const MICROSOFT_FOUNDRY_AUTH_MODES = [
  "entra_service_principal",
  "api_key",
] as const;
export type MicrosoftFoundryAuthMode = (typeof MICROSOFT_FOUNDRY_AUTH_MODES)[number];

export const MICROSOFT_FOUNDRY_ENVIRONMENT_MODES = [
  "computer",
  "sandbox",
] as const;
export type MicrosoftFoundryEnvironmentMode =
  (typeof MICROSOFT_FOUNDRY_ENVIRONMENT_MODES)[number];

const UUID_LIKE_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const FOUNDRY_HOST_SUFFIXES = [
  ".services.ai.azure.com",
  ".cognitiveservices.azure.com",
  ".openai.azure.com",
] as const;

const ACR_HOST_SUFFIX = ".azurecr.io";
const BLOB_HOST_SUFFIX = ".blob.core.windows.net";
const TRUSTED_AZURE_PORTAL_HOSTS = new Set([
  "ai.azure.com",
  "ml.azure.com",
  "portal.azure.com",
  "ms.portal.azure.com",
  "portal.azure.us",
  "ai.azure.us",
  "portal.azure.cn",
]);
const AKS_RESOURCE_ID_PATTERN =
  /^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[A-Za-z0-9._()-]{1,90}\/providers\/Microsoft\.ContainerService\/managedClusters\/[A-Za-z0-9_-]{1,63}$/i;

export function isValidMicrosoftFoundryPortalUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return TRUSTED_AZURE_PORTAL_HOSTS.has(host);
}

export function sanitizeMicrosoftFoundryPortalUrl(
  rawUrl?: string | null,
  fallback = "https://ai.azure.com",
): string {
  if (typeof rawUrl === "string" && isValidMicrosoftFoundryPortalUrl(rawUrl)) {
    return new URL(rawUrl.trim()).toString();
  }
  return isValidMicrosoftFoundryPortalUrl(fallback)
    ? fallback
    : "https://ai.azure.com";
}

export interface ParsedMicrosoftFoundryEndpoint {
  projectEndpoint: string;
  accountOrigin: string;
  accountName: string;
  projectName: string;
  openAiBaseUrl: string;
  isLoopbackTestEndpoint: boolean;
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]";
}

/**
 * Validates and normalizes a Microsoft Foundry project endpoint:
 * `https://<account>.services.ai.azure.com/api/projects/<project>`
 */
export function parseMicrosoftFoundryProjectEndpoint(
  rawUrl: string,
  options: { allowLoopbackHttpForTest?: boolean } = {},
): ParsedMicrosoftFoundryEndpoint | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback = isLoopbackHostname(hostname);
  if (isLoopback) {
    if (!options.allowLoopbackHttpForTest) return null;
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  } else {
    if (parsed.protocol !== "https:") return null;
    if (!FOUNDRY_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
      return null;
    }
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  const match = /^\/api\/projects\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/.exec(
    cleanPath,
  );
  if (!match) return null;
  const projectName = match[1]!;
  const accountName = isLoopback
    ? "local-foundry-test"
    : hostname.split(".")[0] ?? "";
  if (!accountName || !/^[a-z0-9][a-z0-9-]{0,63}$/i.test(accountName)) {
    return null;
  }
  const accountOrigin = `${parsed.protocol}//${parsed.host}`;
  return {
    projectEndpoint: `${accountOrigin}/api/projects/${projectName}`,
    accountOrigin,
    accountName,
    projectName,
    openAiBaseUrl: `${accountOrigin}/openai/v1`,
    isLoopbackTestEndpoint: isLoopback,
  };
}

export function buildMicrosoftFoundryPortalUrl(input: {
  projectEndpoint: string;
  agentName?: string | null;
}): string {
  const parsed = parseMicrosoftFoundryProjectEndpoint(input.projectEndpoint, {
    allowLoopbackHttpForTest: true,
  });
  if (!parsed) return "https://ai.azure.com";
  const base = `https://ai.azure.com/foundryProject/${encodeURIComponent(parsed.projectName)}`;
  return input.agentName
    ? `${base}/agents/${encodeURIComponent(input.agentName)}`
    : base;
}

export const microsoftFoundryConnectionConfigSchema = z
  .object({
    projectEndpoint: z.string().trim().min(1).max(2048),
    authMode: z
      .enum(MICROSOFT_FOUNDRY_AUTH_MODES)
      .default("entra_service_principal"),
    tenantId: z
      .string()
      .trim()
      .regex(UUID_LIKE_PATTERN, "Tenant ID must be a valid Entra tenant UUID")
      .optional(),
    clientId: z
      .string()
      .trim()
      .regex(UUID_LIKE_PATTERN, "Client ID must be a valid Entra application UUID")
      .optional(),
    acrLoginServer: z
      .string()
      .trim()
      .max(255)
      .refine(
        (val) =>
          !val ||
          (/^[a-z0-9][a-z0-9-]{2,62}\.azurecr\.io$/i.test(val) &&
            val.toLowerCase().endsWith(ACR_HOST_SUFFIX)),
        "ACR login server must look like <registry>.azurecr.io",
      )
      .optional(),
    blobAccountUrl: z
      .string()
      .trim()
      .max(512)
      .refine((val) => {
        if (!val) return true;
        try {
          const u = new URL(val);
          return (
            u.protocol === "https:" &&
            !u.username &&
            !u.password &&
            u.hostname.toLowerCase().endsWith(BLOB_HOST_SUFFIX)
          );
        } catch {
          return false;
        }
      }, "Blob storage URL must be https://<account>.blob.core.windows.net")
      .optional(),
    blobContainer: z
      .string()
      .trim()
      .regex(
        /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/,
        "Blob container must be 3-63 lowercase letters, numbers, or hyphens",
      )
      .optional(),
    aksResourceId: z
      .string()
      .trim()
      .regex(
        AKS_RESOURCE_ID_PATTERN,
        "AKS resource ID must be a valid Microsoft.ContainerService/managedClusters resource ID",
      )
      .optional(),
    defaultModel: z.string().trim().min(1).max(256).optional(),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    if (cfg.authMode === "entra_service_principal") {
      if (!cfg.tenantId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["tenantId"],
          message: "Tenant ID is required for Entra Service Principal authentication.",
        });
      }
      if (!cfg.clientId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["clientId"],
          message: "Client ID is required for Entra Service Principal authentication.",
        });
      }
    }
  });

export type MicrosoftFoundryConnectionConfig = z.infer<
  typeof microsoftFoundryConnectionConfigSchema
>;

export const microsoftFoundryDiscoveredModelSchema = z
  .object({
    id: z.string().trim().min(1).max(256),
    label: z.string().trim().min(1).max(256),
    modelName: z.string().trim().max(256).optional(),
    modelVersion: z.string().trim().max(128).optional(),
    publisher: z.string().trim().max(128).optional(),
  })
  .strict();

export type MicrosoftFoundryDiscoveredModel = z.infer<
  typeof microsoftFoundryDiscoveredModelSchema
>;

export const microsoftFoundryDiscoveredAgentSchema = z
  .object({
    name: z.string().trim().min(1).max(256),
    displayName: z.string().trim().min(1).max(256),
    description: z.string().trim().max(4000).default(""),
    kind: z.enum(["hosted", "prompt", "workflow", "unknown"]).default("hosted"),
    activeVersion: z.string().trim().max(128).nullable().default(null),
    protocols: z
      .array(z.enum(MICROSOFT_FOUNDRY_PROTOCOLS))
      .min(1)
      .default(["responses"]),
    portalUrl: z
      .string()
      .trim()
      .max(2048)
      .refine(
        isValidMicrosoftFoundryPortalUrl,
        "Foundry portal URL must be an official Azure AI or Azure Portal HTTPS URL",
      ),
    skills: z.array(z.string().trim().min(1).max(256)).max(64).default([]),
  })
  .strict();

export type MicrosoftFoundryDiscoveredAgent = z.infer<
  typeof microsoftFoundryDiscoveredAgentSchema
>;

export const azureFoundryRunnerAgentConfigSchema = z
  .object({
    provider: z.literal("azure_foundry"),
    connectionId: z.string().uuid(),
    foundryAgentName: z.string().trim().min(1).max(256),
    foundryAgentVersion: z.string().trim().min(1).max(128).optional(),
    foundryProtocol: z.enum(MICROSOFT_FOUNDRY_PROTOCOLS).default("responses"),
    enablePaperclipMcp: z.boolean().default(false),
    foundryPortalUrl: z
      .string()
      .trim()
      .max(2048)
      .refine(
        isValidMicrosoftFoundryPortalUrl,
        "Foundry portal URL must be an official Azure AI or Azure Portal HTTPS URL",
      )
      .optional(),
    companyContextInstructions: z.string().max(65_536).optional(),
    maxEstimatedSessionCostUsd: z.number().positive().max(10_000).default(5),
  })
  .strict();

export type AzureFoundryRunnerAgentConfig = z.infer<
  typeof azureFoundryRunnerAgentConfigSchema
>;

export const azureFoundryEnvironmentDriverConfigSchema = z
  .object({
    connectionId: z.string().uuid(),
    hostedAgentName: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,126}$/)
      .default("paperclip-foundry-runner"),
    hostedAgentVersion: z.string().trim().max(128).optional(),
    mode: z.enum(MICROSOFT_FOUNDRY_ENVIRONMENT_MODES).default("computer"),
    idleTimeoutSeconds: z.number().int().min(120).max(14_400).default(900),
    stopSessionOnTurnEnd: z.boolean().default(false),
    blobSnapshotEnabled: z.boolean().default(true),
    aksResourceId: z
      .string()
      .trim()
      .regex(AKS_RESOURCE_ID_PATTERN)
      .optional(),
  })
  .strict();

export type AzureFoundryEnvironmentDriverConfig = z.infer<
  typeof azureFoundryEnvironmentDriverConfigSchema
>;

export const microsoftFoundryConnectionSummarySchema = z
  .object({
    id: z.string().uuid(),
    grantId: z.string().uuid(),
    companyId: z.string().uuid(),
    name: z.string().trim().min(1).max(160),
    ownership: z.enum(["personal", "shared"]),
    status: z.enum(["connected", "needs_attention", "expired", "revoked"]),
    projectEndpoint: z.string().trim().min(1).max(2048),
    accountName: z.string().trim().min(1).max(128),
    projectName: z.string().trim().min(1).max(128),
    openAiBaseUrl: z.string().trim().min(1).max(2048),
    portalUrl: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .refine(
        isValidMicrosoftFoundryPortalUrl,
        "Foundry portal URL must be an official Azure AI or Azure Portal HTTPS URL",
      ),
    authMode: z.enum(MICROSOFT_FOUNDRY_AUTH_MODES),
    tenantId: z.string().trim().optional(),
    clientId: z.string().trim().optional(),
    acrLoginServer: z.string().trim().optional(),
    blobAccountUrl: z.string().trim().optional(),
    blobContainer: z.string().trim().optional(),
    aksResourceId: z.string().trim().optional(),
    defaultModel: z.string().trim().optional(),
    hasAcr: z.boolean(),
    hasBlobStorage: z.boolean(),
    hasByoAks: z.boolean(),
    models: z.array(
      z
        .object({
          id: z.string().trim().min(1).max(256),
          label: z.string().trim().max(160).optional(),
        })
        .strict(),
    ),
  })
  .strict();

export type MicrosoftFoundryConnectionSummary = z.infer<
  typeof microsoftFoundryConnectionSummarySchema
>;

export const microsoftFoundryPreflightRequestSchema = z.union([
  z
    .object({
      connectionId: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      config: microsoftFoundryConnectionConfigSchema,
      credential: z.string().trim().min(1).max(32_768),
    })
    .strict(),
]);

export type MicrosoftFoundryPreflightRequest = z.infer<
  typeof microsoftFoundryPreflightRequestSchema
>;

export const microsoftFoundryPreflightResultSchema = z
  .object({
    ok: z.boolean(),
    projectEndpoint: z.string().trim().min(1).max(2048),
    accountName: z.string().trim().min(1).max(128),
    projectName: z.string().trim().min(1).max(128),
    openAiBaseUrl: z.string().trim().min(1).max(2048),
    portalUrl: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .refine(
        isValidMicrosoftFoundryPortalUrl,
        "Foundry portal URL must be an official Azure AI or Azure Portal HTTPS URL",
      ),
    authMode: z.enum(MICROSOFT_FOUNDRY_AUTH_MODES),
    models: z.array(microsoftFoundryDiscoveredModelSchema),
    agents: z.array(microsoftFoundryDiscoveredAgentSchema),
    warnings: z.array(z.string().max(1000)).default([]),
  })
  .strict();

export type MicrosoftFoundryPreflightResult = z.infer<
  typeof microsoftFoundryPreflightResultSchema
>;
