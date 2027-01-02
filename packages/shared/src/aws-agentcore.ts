import { z } from "zod";

export const AWS_AGENTCORE_PROTOCOLS = ["invocations", "a2a"] as const;
export type AwsAgentCoreProtocol = (typeof AWS_AGENTCORE_PROTOCOLS)[number];

export const AWS_AGENTCORE_AUTH_MODES = [
  "iam_role_oidc",
  "iam_access_key",
] as const;
export type AwsAgentCoreAuthMode = (typeof AWS_AGENTCORE_AUTH_MODES)[number];

export const AWS_AGENTCORE_ENVIRONMENT_MODES = ["computer", "sandbox"] as const;
export type AwsAgentCoreEnvironmentMode =
  (typeof AWS_AGENTCORE_ENVIRONMENT_MODES)[number];

export const AWS_AGENTCORE_OIDC_SENTINEL_PREFIX = "paperclip-aws-oidc:";

export const AWS_AGENTCORE_REGION_PATTERN = /^[a-z]{2}(?:-[a-z]+)+-\d$/;
export const AWS_AGENTCORE_ACCOUNT_ID_PATTERN = /^[0-9]{12}$/;
export const AWS_AGENTCORE_IAM_ROLE_ARN_PATTERN =
  /^arn:(aws[a-z-]*):iam::([0-9]{12}):role\/((?:[A-Za-z0-9+=,.@_-]+\/)*)([A-Za-z0-9+=,.@_-]{1,64})$/;
export const AWS_AGENTCORE_IAM_ACCESS_KEY_ID_PATTERN = /^A[A-Z0-9]{15,127}$/;
export const AWS_AGENTCORE_RUNTIME_ARN_PATTERN =
  /^arn:aws(?:-[a-z]+)*:bedrock-agentcore:([a-z]{2}(?:-[a-z]+)+-\d):([0-9]{12}):runtime\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;
export const AWS_AGENTCORE_EKS_CLUSTER_ARN_PATTERN =
  /^arn:aws(?:-[a-z]+)*:eks:[a-z]{2}(?:-[a-z]+)+-\d:[0-9]{12}:cluster\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const AWS_AGENTCORE_EFS_FILESYSTEM_ID_PATTERN = /^fs-[0-9a-f]{8,40}$/i;
export const AWS_AGENTCORE_S3_BUCKET_PATTERN =
  /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

export const AWS_AGENTCORE_SUPPORTED_REGIONS = [
  { value: "us-east-1", label: "US East (N. Virginia) — us-east-1" },
  { value: "us-west-2", label: "US West (Oregon) — us-west-2" },
  { value: "us-east-2", label: "US East (Ohio) — us-east-2" },
  { value: "eu-central-1", label: "Europe (Frankfurt) — eu-central-1" },
  { value: "eu-west-1", label: "Europe (Ireland) — eu-west-1" },
  { value: "eu-west-2", label: "Europe (London) — eu-west-2" },
  { value: "ap-northeast-1", label: "Asia Pacific (Tokyo) — ap-northeast-1" },
  { value: "ap-southeast-1", label: "Asia Pacific (Singapore) — ap-southeast-1" },
  { value: "ap-southeast-2", label: "Asia Pacific (Sydney) — ap-southeast-2" },
] as const;

export function buildAwsAgentCoreOidcCredentialSentinel(roleArn: string): string {
  return `${AWS_AGENTCORE_OIDC_SENTINEL_PREFIX}${roleArn.trim()}`;
}

export function isValidAwsAgentCoreConsoleUrl(rawUrl: string): boolean {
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
  return (
    host === "console.aws.amazon.com" ||
    /^[a-z0-9-]+\.console\.aws\.amazon\.com$/.test(host) ||
    host === "console.amazonaws-us-gov.com" ||
    /^[a-z0-9-]+\.console\.amazonaws-us-gov\.com$/.test(host)
  );
}

export function sanitizeAwsAgentCoreConsoleUrl(
  rawUrl?: string | null,
  fallback = "https://console.aws.amazon.com/bedrock-agentcore/home",
): string {
  if (typeof rawUrl === "string" && isValidAwsAgentCoreConsoleUrl(rawUrl)) {
    return new URL(rawUrl.trim()).toString();
  }
  return isValidAwsAgentCoreConsoleUrl(fallback)
    ? fallback
    : "https://console.aws.amazon.com/bedrock-agentcore/home";
}

export interface ParsedAwsAgentCoreRuntimeArn {
  runtimeArn: string;
  region: string;
  accountId: string;
  runtimeId: string;
}

export function parseAwsAgentCoreRuntimeArn(
  rawArn: string,
): ParsedAwsAgentCoreRuntimeArn | null {
  const trimmed = rawArn.trim();
  const match = AWS_AGENTCORE_RUNTIME_ARN_PATTERN.exec(trimmed);
  if (!match) return null;
  return {
    runtimeArn: trimmed,
    region: match[1]!,
    accountId: match[2]!,
    runtimeId: match[3]!,
  };
}

export function extractAwsAccountIdFromRoleArn(
  roleArn?: string | null,
): string | null {
  if (typeof roleArn !== "string") return null;
  const match = AWS_AGENTCORE_IAM_ROLE_ARN_PATTERN.exec(roleArn.trim());
  return match?.[2] ?? null;
}

export interface AwsAgentCoreRegionEndpoints {
  region: string;
  bedrockRuntimeOrigin: string;
  openAiBaseUrl: string;
  bedrockControlOrigin: string;
  agentCoreDataOrigin: string;
  agentCoreControlOrigin: string;
  stsOrigin: string;
}

export function resolveAwsAgentCoreRegionEndpoints(
  region: string,
): AwsAgentCoreRegionEndpoints | null {
  const trimmed = region.trim();
  if (!AWS_AGENTCORE_REGION_PATTERN.test(trimmed)) return null;
  return {
    region: trimmed,
    bedrockRuntimeOrigin: `https://bedrock-runtime.${trimmed}.amazonaws.com`,
    openAiBaseUrl: `https://bedrock-runtime.${trimmed}.amazonaws.com/openai/v1`,
    bedrockControlOrigin: `https://bedrock.${trimmed}.amazonaws.com`,
    agentCoreDataOrigin: `https://bedrock-agentcore.${trimmed}.amazonaws.com`,
    agentCoreControlOrigin: `https://bedrock-agentcore-control.${trimmed}.amazonaws.com`,
    stsOrigin: `https://sts.${trimmed}.amazonaws.com`,
  };
}

export function buildAwsAgentCoreConsoleUrl(input: {
  region?: string | null;
  runtimeArn?: string | null;
  runtimeId?: string | null;
}): string {
  const parsedArn = input.runtimeArn
    ? parseAwsAgentCoreRuntimeArn(input.runtimeArn)
    : null;
  const region =
    parsedArn?.region ??
    (typeof input.region === "string" &&
    AWS_AGENTCORE_REGION_PATTERN.test(input.region.trim())
      ? input.region.trim()
      : "us-east-1");
  const runtimeId =
    parsedArn?.runtimeId ??
    (typeof input.runtimeId === "string" && input.runtimeId.trim().length > 0
      ? input.runtimeId.trim()
      : null);
  const base = `https://${region}.console.aws.amazon.com/bedrock-agentcore/home?region=${encodeURIComponent(region)}`;
  return runtimeId
    ? `${base}#/runtimes/${encodeURIComponent(runtimeId)}`
    : `${base}#/runtimes`;
}

export const awsAgentCoreConnectionConfigSchema = z
  .object({
    region: z
      .string()
      .trim()
      .regex(
        AWS_AGENTCORE_REGION_PATTERN,
        "AWS region must look like us-east-1 or us-west-2",
      )
      .default("us-east-1"),
    authMode: z.enum(AWS_AGENTCORE_AUTH_MODES).default("iam_role_oidc"),
    roleArn: z
      .string()
      .trim()
      .regex(
        AWS_AGENTCORE_IAM_ROLE_ARN_PATTERN,
        "IAM Role ARN must look like arn:aws:iam::123456789012:role/role-name",
      )
      .optional(),
    accessKeyId: z
      .string()
      .trim()
      .regex(
        AWS_AGENTCORE_IAM_ACCESS_KEY_ID_PATTERN,
        "Access key ID must look like AKIA...",
      )
      .optional(),
    accountId: z
      .string()
      .trim()
      .regex(
        AWS_AGENTCORE_ACCOUNT_ID_PATTERN,
        "AWS account ID must be a 12-digit number",
      )
      .optional(),
    workloadIdentityIssuer: z.string().trim().url().max(2048).optional(),
    s3Bucket: z
      .string()
      .trim()
      .regex(
        AWS_AGENTCORE_S3_BUCKET_PATTERN,
        "S3 bucket name must be 3-63 lowercase letters, numbers, dots, or hyphens",
      )
      .optional(),
    s3Prefix: z.string().trim().max(256).optional(),
    eksClusterArn: z
      .string()
      .trim()
      .regex(
        AWS_AGENTCORE_EKS_CLUSTER_ARN_PATTERN,
        "EKS cluster ARN must be a valid Amazon EKS cluster ARN",
      )
      .optional(),
    efsFileSystemId: z
      .string()
      .trim()
      .regex(
        AWS_AGENTCORE_EFS_FILESYSTEM_ID_PATTERN,
        "EFS file system ID must look like fs-...",
      )
      .optional(),
    defaultModel: z.string().trim().min(1).max(256).optional(),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    if (cfg.authMode === "iam_role_oidc" && !cfg.roleArn) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["roleArn"],
        message: "IAM Role ARN is required for Workload Identity OIDC authentication.",
      });
    }
    if (cfg.authMode === "iam_access_key" && !cfg.accessKeyId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["accessKeyId"],
        message: "AWS Access Key ID is required for IAM Access Key authentication.",
      });
    }
  });

export type AwsAgentCoreConnectionConfig = z.infer<
  typeof awsAgentCoreConnectionConfigSchema
>;

export const awsAgentCoreDiscoveredModelSchema = z
  .object({
    id: z.string().trim().min(1).max(256),
    label: z.string().trim().min(1).max(256),
    modelName: z.string().trim().max(256).optional(),
    providerName: z.string().trim().max(128).optional(),
    inferenceTypes: z.array(z.string().trim().max(64)).max(16).optional(),
  })
  .strict();

export type AwsAgentCoreDiscoveredModel = z.infer<
  typeof awsAgentCoreDiscoveredModelSchema
>;

export const awsAgentCoreDiscoveredRuntimeSchema = z
  .object({
    runtimeArn: z
      .string()
      .trim()
      .regex(
        AWS_AGENTCORE_RUNTIME_ARN_PATTERN,
        "Runtime ARN must be a valid bedrock-agentcore runtime ARN",
      ),
    runtimeId: z.string().trim().min(1).max(256),
    name: z.string().trim().min(1).max(256),
    displayName: z.string().trim().min(1).max(256),
    description: z.string().trim().max(4000).default(""),
    status: z.string().trim().max(64).default("READY"),
    activeVersion: z.string().trim().max(128).nullable().default(null),
    qualifier: z.string().trim().max(128).optional(),
    protocols: z
      .array(z.enum(AWS_AGENTCORE_PROTOCOLS))
      .min(1)
      .default(["invocations"]),
    consoleUrl: z
      .string()
      .trim()
      .max(2048)
      .refine(
        isValidAwsAgentCoreConsoleUrl,
        "AWS Console URL must be an official AWS Console HTTPS URL",
      ),
    containerUri: z.string().trim().max(1024).optional(),
    skills: z.array(z.string().trim().min(1).max(256)).max(64).default([]),
  })
  .strict();

export type AwsAgentCoreDiscoveredRuntime = z.infer<
  typeof awsAgentCoreDiscoveredRuntimeSchema
>;

export const awsAgentCoreRunnerAgentConfigSchema = z
  .object({
    provider: z.literal("aws_agentcore"),
    agentCoreMode: z.literal("runtime").default("runtime"),
    connectionId: z.string().uuid(),
    runtimeArn: z
      .string()
      .trim()
      .regex(
        AWS_AGENTCORE_RUNTIME_ARN_PATTERN,
        "AgentCore runtime ARN must be a valid bedrock-agentcore runtime ARN",
      ),
    agentCoreAgentName: z.string().trim().min(1).max(256),
    agentCoreQualifier: z.string().trim().min(1).max(128).optional(),
    agentCoreProtocol: z.enum(AWS_AGENTCORE_PROTOCOLS).default("invocations"),
    enablePaperclipMcp: z.boolean().default(true),
    agentCoreConsoleUrl: z
      .string()
      .trim()
      .max(2048)
      .refine(
        isValidAwsAgentCoreConsoleUrl,
        "AWS Console URL must be an official AWS Console HTTPS URL",
      )
      .optional(),
    companyContextInstructions: z.string().max(65_536).optional(),
    maxEstimatedSessionCostUsd: z.number().positive().max(10_000).default(5),
  })
  .strict();

export type AwsAgentCoreRunnerAgentConfig = z.infer<
  typeof awsAgentCoreRunnerAgentConfigSchema
>;

export const awsAgentCoreEnvironmentDriverConfigSchema = z
  .object({
    connectionId: z.string().uuid(),
    agentRuntimeArn: z
      .string()
      .trim()
      .regex(AWS_AGENTCORE_RUNTIME_ARN_PATTERN),
    qualifier: z.string().trim().max(128).optional(),
    mode: z.enum(AWS_AGENTCORE_ENVIRONMENT_MODES).default("computer"),
    idleTimeoutSeconds: z.number().int().min(120).max(28_800).default(900),
    stopSessionOnTurnEnd: z.boolean().default(false),
    s3SnapshotEnabled: z.boolean().default(true),
    eksClusterArn: z
      .string()
      .trim()
      .regex(AWS_AGENTCORE_EKS_CLUSTER_ARN_PATTERN)
      .optional(),
    efsFileSystemId: z
      .string()
      .trim()
      .regex(AWS_AGENTCORE_EFS_FILESYSTEM_ID_PATTERN)
      .optional(),
  })
  .strict();

export type AwsAgentCoreEnvironmentDriverConfig = z.infer<
  typeof awsAgentCoreEnvironmentDriverConfigSchema
>;

export const awsAgentCoreConnectionSummarySchema = z
  .object({
    id: z.string().uuid(),
    grantId: z.string().uuid(),
    companyId: z.string().uuid(),
    name: z.string().trim().min(1).max(160),
    ownership: z.enum(["personal", "shared"]),
    status: z.enum(["connected", "needs_attention", "expired", "revoked"]),
    region: z.string().trim().regex(AWS_AGENTCORE_REGION_PATTERN),
    accountId: z.string().trim().optional(),
    openAiBaseUrl: z.string().trim().min(1).max(2048),
    consoleUrl: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .refine(
        isValidAwsAgentCoreConsoleUrl,
        "AWS Console URL must be an official AWS Console HTTPS URL",
      ),
    authMode: z.enum(AWS_AGENTCORE_AUTH_MODES),
    roleArn: z.string().trim().optional(),
    accessKeyId: z.string().trim().optional(),
    s3Bucket: z.string().trim().optional(),
    s3Prefix: z.string().trim().optional(),
    eksClusterArn: z.string().trim().optional(),
    efsFileSystemId: z.string().trim().optional(),
    defaultModel: z.string().trim().optional(),
    hasS3Storage: z.boolean(),
    hasByoEks: z.boolean(),
    hasEfs: z.boolean(),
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

export type AwsAgentCoreConnectionSummary = z.infer<
  typeof awsAgentCoreConnectionSummarySchema
>;

export const awsAgentCorePreflightRequestSchema = z.union([
  z
    .object({
      connectionId: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      config: awsAgentCoreConnectionConfigSchema,
      credential: z.string().trim().max(32_768).optional(),
      connectionId: z.string().uuid().optional(),
    })
    .strict(),
]);

export type AwsAgentCorePreflightRequest = z.infer<
  typeof awsAgentCorePreflightRequestSchema
>;

export const awsAgentCorePreflightResultSchema = z
  .object({
    ok: z.boolean(),
    region: z.string().trim().regex(AWS_AGENTCORE_REGION_PATTERN),
    accountId: z.string().trim().optional(),
    callerArn: z.string().trim().optional(),
    openAiBaseUrl: z.string().trim().min(1).max(2048),
    consoleUrl: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .refine(
        isValidAwsAgentCoreConsoleUrl,
        "AWS Console URL must be an official AWS Console HTTPS URL",
      ),
    authMode: z.enum(AWS_AGENTCORE_AUTH_MODES),
    workloadIdentityIssuer: z.string().trim().url().max(2048).optional(),
    models: z.array(awsAgentCoreDiscoveredModelSchema),
    runtimes: z.array(awsAgentCoreDiscoveredRuntimeSchema),
    warnings: z.array(z.string().max(1000)).default([]),
  })
  .strict();

export type AwsAgentCorePreflightResult = z.infer<
  typeof awsAgentCorePreflightResultSchema
>;

export const awsAgentCoreRoleSetupRequestSchema = z
  .object({
    connectionId: z.string().uuid(),
    region: z
      .string()
      .trim()
      .regex(AWS_AGENTCORE_REGION_PATTERN)
      .default("us-east-1"),
    s3Bucket: z
      .string()
      .trim()
      .regex(AWS_AGENTCORE_S3_BUCKET_PATTERN)
      .optional(),
  })
  .strict();

export type AwsAgentCoreRoleSetupRequest = z.infer<
  typeof awsAgentCoreRoleSetupRequestSchema
>;

export const awsAgentCoreRoleSetupResultSchema = z
  .object({
    connectionId: z.string().uuid(),
    issuer: z.string().trim().url(),
    audience: z.string().trim().min(1),
    subject: z.string().trim().min(1),
    providerHost: z.string().trim().min(1),
    roleName: z.string().trim().min(1),
    region: z.string().trim().regex(AWS_AGENTCORE_REGION_PATTERN),
    trustPolicy: z.record(z.string(), z.unknown()),
    permissionsPolicy: z.record(z.string(), z.unknown()),
    cloudFormationTemplate: z.string().min(1),
    cloudFormationConsoleUrl: z
      .string()
      .trim()
      .refine(isValidAwsAgentCoreConsoleUrl),
    agentSetupPrompt: z.string().min(1),
  })
  .strict();

export type AwsAgentCoreRoleSetupResult = z.infer<
  typeof awsAgentCoreRoleSetupResultSchema
>;
