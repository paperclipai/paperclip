import { z } from "zod";
import {
  COMPANY_STORAGE_AZURE_AUTH_MODES,
  COMPANY_STORAGE_BACKEND_STATUSES,
  COMPANY_STORAGE_PROVIDERS,
  STORAGE_PROVIDERS,
  type CompanyStorageAzureAuthMode,
  type CompanyStorageBackendStatus,
  type CompanyStorageProvider,
  type StorageProvider,
} from "./constants.js";

const nonEmptyTrimmed = z.string().trim().min(1);
const secretValueSchema = z
  .string()
  .min(1)
  .max(16_384)
  .refine((value) => !value.includes("\0"), "Credential must not contain NUL bytes");

const keyPrefixSchema = z
  .string()
  .max(256)
  .default("")
  .transform((value) => value.trim().replace(/^\/+/, "").replace(/\/+$/, ""))
  .refine(
    (value) => !value.includes("..") && !/[\\\u0000-\u001f\u007f]/.test(value),
    "Invalid keyPrefix",
  );

export const companyStorageS3ConfigSchema = z
  .object({
    bucket: nonEmptyTrimmed.max(255),
    region: nonEmptyTrimmed.max(128).default("us-east-1"),
    endpoint: z.string().trim().url().max(2048).nullable().optional(),
    forcePathStyle: z.boolean().default(false),
    keyPrefix: keyPrefixSchema,
  })
  .strict();

export type CompanyStorageS3Config = z.infer<typeof companyStorageS3ConfigSchema>;

export const companyStorageS3SecretRefsSchema = z
  .object({
    accessKeyIdSecretId: z.string().uuid(),
    secretAccessKeySecretId: z.string().uuid(),
    sessionTokenSecretId: z.string().uuid().nullable().optional(),
  })
  .strict();

export type CompanyStorageS3SecretRefs = z.infer<typeof companyStorageS3SecretRefsSchema>;

export const companyStorageS3InlineCredentialsSchema = z
  .object({
    accessKeyId: secretValueSchema,
    secretAccessKey: secretValueSchema,
    sessionToken: secretValueSchema.nullable().optional(),
  })
  .strict();

export type CompanyStorageS3InlineCredentials = z.infer<
  typeof companyStorageS3InlineCredentialsSchema
>;

export const companyStorageAzureBlobConfigSchema = z
  .object({
    authMode: z.enum(COMPANY_STORAGE_AZURE_AUTH_MODES),
    containerUrl: z.string().trim().url().max(2048),
    accountName: z
      .string()
      .trim()
      .regex(/^[a-z0-9]{3,24}$/, "Azure Storage account name must be 3-24 lowercase letters/digits")
      .optional(),
    containerName: z
      .string()
      .trim()
      .regex(
        /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/,
        "Azure Blob container name must be 3-63 lowercase letters, numbers, or hyphens",
      )
      .optional(),
    tenantId: z.string().uuid().nullable().optional(),
    clientId: z.string().trim().min(1).max(256).nullable().optional(),
    keyPrefix: keyPrefixSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.authMode === "entra_service_principal") {
      if (!value.tenantId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["tenantId"],
          message: "tenantId is required for Entra Service Principal auth",
        });
      }
      if (!value.clientId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["clientId"],
          message: "clientId is required for Entra Service Principal auth",
        });
      }
    }
  });

export type CompanyStorageAzureBlobConfig = z.infer<typeof companyStorageAzureBlobConfigSchema>;

export const companyStorageAzureBlobSecretRefsSchema = z
  .object({
    accountKeySecretId: z.string().uuid().nullable().optional(),
    clientSecretSecretId: z.string().uuid().nullable().optional(),
  })
  .strict();

export type CompanyStorageAzureBlobSecretRefs = z.infer<
  typeof companyStorageAzureBlobSecretRefsSchema
>;

export const companyStorageAzureBlobInlineCredentialsSchema = z
  .object({
    accountKey: secretValueSchema.nullable().optional(),
    clientSecret: secretValueSchema.nullable().optional(),
  })
  .strict();

export type CompanyStorageAzureBlobInlineCredentials = z.infer<
  typeof companyStorageAzureBlobInlineCredentialsSchema
>;

export type CompanyStorageBackendStoredConfig =
  | CompanyStorageS3Config
  | CompanyStorageAzureBlobConfig;

export type CompanyStorageBackendStoredSecretRefs =
  | CompanyStorageS3SecretRefs
  | CompanyStorageAzureBlobSecretRefs;

export const upsertCompanyStorageBackendS3Schema = z
  .object({
    provider: z.literal("s3"),
    status: z.enum(COMPANY_STORAGE_BACKEND_STATUSES).default("active"),
    fallbackReadDefault: z.boolean().default(true),
    config: companyStorageS3ConfigSchema,
    secretRefs: companyStorageS3SecretRefsSchema.optional(),
    credentials: companyStorageS3InlineCredentialsSchema.optional(),
    skipPreflightProbe: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.secretRefs && value.credentials) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["credentials"],
        message: "Provide either secretRefs or inline credentials, not both",
      });
    }
  });

export const upsertCompanyStorageBackendAzureSchema = z
  .object({
    provider: z.literal("azure_blob"),
    status: z.enum(COMPANY_STORAGE_BACKEND_STATUSES).default("active"),
    fallbackReadDefault: z.boolean().default(true),
    config: companyStorageAzureBlobConfigSchema,
    secretRefs: companyStorageAzureBlobSecretRefsSchema.optional(),
    credentials: companyStorageAzureBlobInlineCredentialsSchema.optional(),
    skipPreflightProbe: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.secretRefs && value.credentials) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["credentials"],
        message: "Provide either secretRefs or inline credentials, not both",
      });
    }
    if (value.config.authMode === "shared_key") {
      if (value.credentials && !value.credentials.accountKey) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["credentials", "accountKey"],
          message: "accountKey is required for shared_key auth",
        });
      }
      if (value.secretRefs && !value.secretRefs.accountKeySecretId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["secretRefs", "accountKeySecretId"],
          message: "accountKeySecretId is required for shared_key auth",
        });
      }
    } else {
      if (value.credentials && !value.credentials.clientSecret) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["credentials", "clientSecret"],
          message: "clientSecret is required for entra_service_principal auth",
        });
      }
      if (value.secretRefs && !value.secretRefs.clientSecretSecretId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["secretRefs", "clientSecretSecretId"],
          message: "clientSecretSecretId is required for entra_service_principal auth",
        });
      }
    }
  });

export const upsertCompanyStorageBackendSchema = z.discriminatedUnion("provider", [
  upsertCompanyStorageBackendS3Schema,
  upsertCompanyStorageBackendAzureSchema,
]);

export type UpsertCompanyStorageBackendInput = z.infer<typeof upsertCompanyStorageBackendSchema>;

export const probeCompanyStorageBackendSchema = z.union([
  z.object({}).strict(),
  upsertCompanyStorageBackendSchema,
]);

export type ProbeCompanyStorageBackendInput = z.infer<typeof probeCompanyStorageBackendSchema>;

export interface CompanyStorageConfiguredCredentialsSummary {
  hasAccessKeyId?: boolean;
  hasSecretAccessKey?: boolean;
  hasSessionToken?: boolean;
  hasAccountKey?: boolean;
  hasClientSecret?: boolean;
}

export interface CompanyStorageBackendSummary {
  id: string;
  companyId: string;
  provider: CompanyStorageProvider;
  status: CompanyStorageBackendStatus;
  fallbackReadDefault: boolean;
  config:
    | {
        bucket: string;
        region: string;
        endpoint: string | null;
        forcePathStyle: boolean;
        keyPrefix: string;
      }
    | {
        authMode: CompanyStorageAzureAuthMode;
        containerUrl: string;
        accountName: string;
        containerName: string;
        tenantId: string | null;
        clientId: string | null;
        keyPrefix: string;
      };
  configuredCredentials: CompanyStorageConfiguredCredentialsSummary;
  lastProbedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CompanyStorageBackendStatusResponse {
  enabled: boolean;
  effectiveProvider: StorageProvider;
  backend: CompanyStorageBackendSummary | null;
}

export interface CompanyStorageBackendProbeResult {
  ok: true;
  provider: CompanyStorageProvider;
  objectKey: string;
  verifiedSha256: string;
  latencyMs: number;
  probedAt: string;
}

export const prepareCompanyStorageSnapshotTargetSchema = z
  .object({
    companyId: z.string().uuid(),
    snapshotKey: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .refine(
        (key) =>
          !key.startsWith("/") &&
          !key.endsWith("/") &&
          !key.includes("..") &&
          /^[a-zA-Z0-9._/-]+$/.test(key),
        "Invalid snapshotKey",
      ),
    contentType: z.string().trim().min(1).max(128).optional(),
    expiresInSeconds: z.number().int().min(60).max(86_400).optional(),
  })
  .strict();

export type PrepareCompanyStorageSnapshotTargetInput = z.infer<
  typeof prepareCompanyStorageSnapshotTargetSchema
>;

export interface CompanyStoragePresignedTransfer {
  url: string;
  method: "PUT" | "GET";
  headers: Record<string, string>;
  expiresAt: string;
}

export interface CompanyStorageSnapshotTarget {
  companyId: string;
  provider: CompanyStorageProvider;
  objectKey: string;
  backend: CompanyStorageBackendSummary;
  put: CompanyStoragePresignedTransfer;
  get: CompanyStoragePresignedTransfer;
}

export { COMPANY_STORAGE_PROVIDERS, STORAGE_PROVIDERS };
