import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { eq } from "drizzle-orm";
import {
  companyStorageBackends,
  type CompanyStorageBackendRow,
  type Db,
} from "@paperclipai/db";
import {
  type CompanyStorageAzureBlobConfig,
  type CompanyStorageAzureBlobSecretRefs,
  type CompanyStorageBackendProbeResult,
  type CompanyStorageBackendStatusResponse,
  type CompanyStorageBackendSummary,
  type CompanyStorageS3Config,
  type CompanyStorageS3SecretRefs,
  type CompanyStorageSnapshotTarget,
  type PrepareCompanyStorageSnapshotTargetInput,
  prepareCompanyStorageSnapshotTargetSchema,
  type ProbeCompanyStorageBackendInput,
  type StorageProvider as StorageProviderId,
  type UpsertCompanyStorageBackendInput,
} from "@paperclipai/shared";
import { notFound, unprocessable } from "../errors.js";
import { getConfiguredSecretProvider } from "../secrets/configured-provider.js";
import {
  createAzureBlobStorageProvider,
  parseValidatedAzureContainerUrl,
} from "../storage/azure-blob-provider.js";
import {
  invalidateCompanyStorageRouterCache,
  type ResolvedCompanyStorageBackend,
} from "../storage/company-storage-router.js";
import { createS3StorageProvider } from "../storage/s3-provider.js";
import type { StorageProvider } from "../storage/types.js";
import { instanceSettingsService } from "./instance-settings.js";
import { secretService } from "./secrets.js";

const STORAGE_SECRET_KEYS = {
  s3AccessKeyId: "byoc_storage_s3_access_key_id",
  s3SecretAccessKey: "byoc_storage_s3_secret_access_key",
  s3SessionToken: "byoc_storage_s3_session_token",
  azureAccountKey: "byoc_storage_azure_account_key",
  azureClientSecret: "byoc_storage_azure_client_secret",
} as const;

export interface CompanyStorageBackendsServiceOptions {
  allowInsecureLoopbackForTest?: boolean;
}

function isPrivateOrDisallowedIpLiteral(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, "").toLowerCase();
  const family = isIP(clean);
  if (family === 0) return false;
  if (family === 4) {
    const parts = clean.split(".").map(Number);
    const [a = 0, b = 0] = parts;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  return (
    clean === "::1" ||
    clean === "::" ||
    clean.startsWith("fe80:") ||
    clean.startsWith("fc") ||
    clean.startsWith("fd")
  );
}

function validateS3EndpointUrl(
  endpoint: string | null | undefined,
  allowInsecureLoopbackForTest?: boolean,
): string | undefined {
  if (!endpoint || !endpoint.trim()) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(endpoint.trim());
  } catch {
    throw unprocessable("S3 endpoint must be a valid URL");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw unprocessable(
      "S3 endpoint must not embed credentials, query parameters, or fragments",
    );
  }
  const allowLoopback =
    allowInsecureLoopbackForTest === true && process.env.NODE_ENV !== "production";
  const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol !== "https:") {
    if (!(allowLoopback && parsed.protocol === "http:" && isLoopback)) {
      throw unprocessable("S3 endpoint must use HTTPS");
    }
  }
  if (
    !allowLoopback &&
    (parsed.hostname === "localhost" ||
      parsed.hostname.endsWith(".local") ||
      parsed.hostname.endsWith(".internal") ||
      isPrivateOrDisallowedIpLiteral(parsed.hostname))
  ) {
    throw unprocessable("S3 endpoint host is not permitted");
  }
  return parsed.toString().replace(/\/+$/, "");
}

async function readStreamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function summarizeRow(
  row: CompanyStorageBackendRow,
  options?: CompanyStorageBackendsServiceOptions,
): CompanyStorageBackendSummary {
  if (row.provider === "s3") {
    const cfg = row.config as CompanyStorageS3Config;
    const refs = row.secretRefs as CompanyStorageS3SecretRefs;
    return {
      id: row.id,
      companyId: row.companyId,
      provider: "s3",
      status: row.status,
      fallbackReadDefault: row.fallbackReadDefault,
      config: {
        bucket: cfg.bucket,
        region: cfg.region,
        endpoint: cfg.endpoint ?? null,
        forcePathStyle: Boolean(cfg.forcePathStyle),
        keyPrefix: cfg.keyPrefix ?? "",
      },
      configuredCredentials: {
        hasAccessKeyId: Boolean(refs?.accessKeyIdSecretId),
        hasSecretAccessKey: Boolean(refs?.secretAccessKeySecretId),
        hasSessionToken: Boolean(refs?.sessionTokenSecretId),
      },
      lastProbedAt: row.lastProbedAt ? row.lastProbedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  const cfg = row.config as CompanyStorageAzureBlobConfig;
  const refs = row.secretRefs as CompanyStorageAzureBlobSecretRefs;
  const parsed = parseValidatedAzureContainerUrl({
    containerUrl: cfg.containerUrl,
    accountName: cfg.accountName,
    containerName: cfg.containerName,
    allowInsecureLoopbackForTest: options?.allowInsecureLoopbackForTest,
  });
  return {
    id: row.id,
    companyId: row.companyId,
    provider: "azure_blob",
    status: row.status,
    fallbackReadDefault: row.fallbackReadDefault,
    config: {
      authMode: cfg.authMode,
      containerUrl: cfg.containerUrl,
      accountName: parsed.accountName,
      containerName: parsed.containerName,
      tenantId: cfg.tenantId ?? null,
      clientId: cfg.clientId ?? null,
      keyPrefix: cfg.keyPrefix ?? "",
    },
    configuredCredentials:
      cfg.authMode === "shared_key"
        ? { hasAccountKey: Boolean(refs?.accountKeySecretId) }
        : { hasClientSecret: Boolean(refs?.clientSecretSecretId) },
    lastProbedAt: row.lastProbedAt ? row.lastProbedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function companyStorageBackendsService(
  db: Db,
  options: CompanyStorageBackendsServiceOptions = {},
) {
  const instanceSettings = instanceSettingsService(db);
  const secretsSvc = secretService(db);

  async function assertByocStorageEnabled(): Promise<void> {
    const experimental = await instanceSettings.getExperimental();
    if (experimental.enableByocStorage !== true) {
      throw unprocessable(
        "Company BYO Object Storage is disabled on this instance. Enable enableByocStorage in Experimental settings first.",
        { code: "byoc_storage_disabled" },
      );
    }
  }

  async function getRow(companyId: string): Promise<CompanyStorageBackendRow | null> {
    const [row] = await db
      .select()
      .from(companyStorageBackends)
      .where(eq(companyStorageBackends.companyId, companyId));
    return row ?? null;
  }

  async function resolveCompanySecret(companyId: string, secretId: string): Promise<string> {
    return secretsSvc.resolveSecretValue(companyId, secretId, "latest", {
      accessContext: {
        consumerType: "system",
        consumerId: "company_storage_backend",
        actorType: "system",
        actorId: null,
      },
    });
  }

  async function assertSecretBelongsToCompany(companyId: string, secretId: string): Promise<void> {
    const secret = await secretsSvc.getById(secretId);
    if (!secret || secret.companyId !== companyId || secret.status !== "active") {
      throw unprocessable("Referenced company secret was not found or is inactive", {
        code: "invalid_storage_secret_ref",
      });
    }
  }

  async function upsertManagedStorageSecret(
    companyId: string,
    key: string,
    label: string,
    value: string,
    actor?: { userId?: string | null },
  ): Promise<string> {
    const existing = await secretsSvc.getByKey(companyId, key);
    if (existing) {
      await secretsSvc.rotate(existing.id, { value }, { userId: actor?.userId ?? null });
      return existing.id;
    }
    const created = await secretsSvc.create(
      companyId,
      {
        name: label,
        key,
        scope: "company",
        provider: getConfiguredSecretProvider(),
        value,
        description: "Managed credential for company BYO object storage backend",
      },
      { userId: actor?.userId ?? null },
    );
    return created.id;
  }

  async function instantiateProviderFromRow(
    row: CompanyStorageBackendRow,
  ): Promise<StorageProvider> {
    if (row.provider === "s3") {
      const cfg = row.config as CompanyStorageS3Config;
      const refs = row.secretRefs as CompanyStorageS3SecretRefs;
      const [accessKeyId, secretAccessKey, sessionToken] = await Promise.all([
        resolveCompanySecret(row.companyId, refs.accessKeyIdSecretId),
        resolveCompanySecret(row.companyId, refs.secretAccessKeySecretId),
        refs.sessionTokenSecretId
          ? resolveCompanySecret(row.companyId, refs.sessionTokenSecretId)
          : Promise.resolve(undefined),
      ]);
      return createS3StorageProvider({
        bucket: cfg.bucket,
        region: cfg.region,
        endpoint: validateS3EndpointUrl(cfg.endpoint, options.allowInsecureLoopbackForTest),
        prefix: cfg.keyPrefix,
        forcePathStyle: cfg.forcePathStyle,
        credentials: {
          accessKeyId,
          secretAccessKey,
          ...(sessionToken ? { sessionToken } : {}),
        },
      });
    }

    const cfg = row.config as CompanyStorageAzureBlobConfig;
    const refs = row.secretRefs as CompanyStorageAzureBlobSecretRefs;
    if (cfg.authMode === "shared_key") {
      if (!refs.accountKeySecretId) {
        throw unprocessable("Azure Blob shared_key backend is missing accountKeySecretId");
      }
      const accountKey = await resolveCompanySecret(row.companyId, refs.accountKeySecretId);
      return createAzureBlobStorageProvider({
        authMode: "shared_key",
        containerUrl: cfg.containerUrl,
        accountName: cfg.accountName,
        containerName: cfg.containerName,
        accountKey,
        prefix: cfg.keyPrefix,
        allowInsecureLoopbackForTest: options.allowInsecureLoopbackForTest,
      });
    }

    if (!refs.clientSecretSecretId || !cfg.tenantId || !cfg.clientId) {
      throw unprocessable("Azure Blob Entra Service Principal backend is incomplete");
    }
    const clientSecret = await resolveCompanySecret(row.companyId, refs.clientSecretSecretId);
    return createAzureBlobStorageProvider({
      authMode: "entra_service_principal",
      companyId: row.companyId,
      containerUrl: cfg.containerUrl,
      accountName: cfg.accountName,
      containerName: cfg.containerName,
      tenantId: cfg.tenantId,
      clientId: cfg.clientId,
      clientSecret,
      prefix: cfg.keyPrefix,
      allowInsecureLoopbackForTest: options.allowInsecureLoopbackForTest,
    });
  }

  async function instantiateCandidateProvider(
    companyId: string,
    input: UpsertCompanyStorageBackendInput,
    existing: CompanyStorageBackendRow | null,
  ): Promise<StorageProvider> {
    if (input.provider === "s3") {
      const endpoint = validateS3EndpointUrl(
        input.config.endpoint,
        options.allowInsecureLoopbackForTest,
      );
      let accessKeyId: string;
      let secretAccessKey: string;
      let sessionToken: string | undefined;
      if (input.credentials) {
        accessKeyId = input.credentials.accessKeyId;
        secretAccessKey = input.credentials.secretAccessKey;
        sessionToken = input.credentials.sessionToken ?? undefined;
      } else {
        const refs =
          input.secretRefs ??
          (existing?.provider === "s3" ? (existing.secretRefs as CompanyStorageS3SecretRefs) : null);
        if (!refs?.accessKeyIdSecretId || !refs.secretAccessKeySecretId) {
          throw unprocessable("S3 credentials or secretRefs are required");
        }
        [accessKeyId, secretAccessKey, sessionToken] = await Promise.all([
          resolveCompanySecret(companyId, refs.accessKeyIdSecretId),
          resolveCompanySecret(companyId, refs.secretAccessKeySecretId),
          refs.sessionTokenSecretId
            ? resolveCompanySecret(companyId, refs.sessionTokenSecretId)
            : Promise.resolve(undefined),
        ]);
      }
      return createS3StorageProvider({
        bucket: input.config.bucket,
        region: input.config.region,
        endpoint,
        prefix: input.config.keyPrefix,
        forcePathStyle: input.config.forcePathStyle,
        credentials: {
          accessKeyId,
          secretAccessKey,
          ...(sessionToken ? { sessionToken } : {}),
        },
      });
    }

    parseValidatedAzureContainerUrl({
      containerUrl: input.config.containerUrl,
      accountName: input.config.accountName,
      containerName: input.config.containerName,
      allowInsecureLoopbackForTest: options.allowInsecureLoopbackForTest,
    });
    if (input.config.authMode === "shared_key") {
      let accountKey = input.credentials?.accountKey ?? undefined;
      if (!accountKey) {
        const secretId =
          input.secretRefs?.accountKeySecretId ??
          (existing?.provider === "azure_blob"
            ? (existing.secretRefs as CompanyStorageAzureBlobSecretRefs).accountKeySecretId
            : null);
        if (!secretId) {
          throw unprocessable("Azure Blob accountKey or accountKeySecretId is required");
        }
        accountKey = await resolveCompanySecret(companyId, secretId);
      }
      return createAzureBlobStorageProvider({
        authMode: "shared_key",
        containerUrl: input.config.containerUrl,
        accountName: input.config.accountName,
        containerName: input.config.containerName,
        accountKey,
        prefix: input.config.keyPrefix,
        allowInsecureLoopbackForTest: options.allowInsecureLoopbackForTest,
      });
    }

    let clientSecret = input.credentials?.clientSecret ?? undefined;
    if (!clientSecret) {
      const secretId =
        input.secretRefs?.clientSecretSecretId ??
        (existing?.provider === "azure_blob"
          ? (existing.secretRefs as CompanyStorageAzureBlobSecretRefs).clientSecretSecretId
          : null);
      if (!secretId) {
        throw unprocessable("Azure Blob clientSecret or clientSecretSecretId is required");
      }
      clientSecret = await resolveCompanySecret(companyId, secretId);
    }
    return createAzureBlobStorageProvider({
      authMode: "entra_service_principal",
      companyId,
      containerUrl: input.config.containerUrl,
      accountName: input.config.accountName,
      containerName: input.config.containerName,
      tenantId: input.config.tenantId!,
      clientId: input.config.clientId!,
      clientSecret,
      prefix: input.config.keyPrefix,
      allowInsecureLoopbackForTest: options.allowInsecureLoopbackForTest,
    });
  }

  async function executeRoundTripProbe(
    companyId: string,
    provider: StorageProvider,
  ): Promise<CompanyStorageBackendProbeResult> {
    const probeKey = `${companyId}/.paperclip-storage-probe/${randomUUID()}`;
    const payload = Buffer.concat([
      Buffer.from("paperclip-byoc-storage-probe:", "utf8"),
      randomBytes(32),
    ]);
    const expectedSha256 = createHash("sha256").update(payload).digest("hex");
    const startedAt = Date.now();
    const signal = AbortSignal.timeout(20_000);
    try {
      await provider.putObject({
        objectKey: probeKey,
        body: payload,
        contentType: "application/octet-stream",
        contentLength: payload.byteLength,
        signal,
      });
      const readBack = await provider.getObject({ objectKey: probeKey, signal });
      const actualBytes = await readStreamToBuffer(readBack.stream);
      const actualSha256 = createHash("sha256").update(actualBytes).digest("hex");
      if (actualSha256 !== expectedSha256) {
        throw new Error("Round-trip SHA-256 verification failed");
      }
      await provider.deleteObject({ objectKey: probeKey, signal });
    } catch (err) {
      await provider.deleteObject({ objectKey: probeKey, signal: AbortSignal.timeout(5_000) }).catch(() => {});
      throw unprocessable(
        `Company storage backend probe failed (${provider.id}): verify bucket/container existence and read/write/delete permissions.`,
        { code: "storage_backend_probe_failed", causeMessage: err instanceof Error ? err.message : undefined },
      );
    }
    const probedAt = new Date().toISOString();
    return {
      ok: true,
      provider: provider.id as "s3" | "azure_blob",
      objectKey: probeKey,
      verifiedSha256: expectedSha256,
      latencyMs: Math.max(0, Date.now() - startedAt),
      probedAt,
    };
  }

  return {
    assertByocStorageEnabled,

    async getStatus(
      companyId: string,
      defaultProviderId: StorageProviderId,
    ): Promise<CompanyStorageBackendStatusResponse> {
      const experimental = await instanceSettings.getExperimental();
      const enabled = experimental.enableByocStorage === true;
      const row = await getRow(companyId);
      const backend = row ? summarizeRow(row, options) : null;
      const effectiveProvider =
        enabled && row?.status === "active" ? row.provider : defaultProviderId;
      return {
        enabled,
        effectiveProvider,
        backend,
      };
    },

    async probe(
      companyId: string,
      input: ProbeCompanyStorageBackendInput,
    ): Promise<CompanyStorageBackendProbeResult> {
      await assertByocStorageEnabled();
      const existing = await getRow(companyId);
      if (input.provider !== "s3" && input.provider !== "azure_blob") {
        if (!existing) {
          throw notFound("No storage backend is configured for this company");
        }
        const provider = await instantiateProviderFromRow(existing);
        const result = await executeRoundTripProbe(companyId, provider);
        await db
          .update(companyStorageBackends)
          .set({ lastProbedAt: new Date(result.probedAt), updatedAt: new Date() })
          .where(eq(companyStorageBackends.id, existing.id));
        return result;
      }
      const provider = await instantiateCandidateProvider(companyId, input, existing);
      return executeRoundTripProbe(companyId, provider);
    },

    async upsert(
      companyId: string,
      input: UpsertCompanyStorageBackendInput,
      actor: { userId?: string | null },
      defaultProviderId: StorageProviderId,
    ): Promise<CompanyStorageBackendStatusResponse> {
      await assertByocStorageEnabled();
      const existing = await getRow(companyId);

      // Validate and preflight-probe BEFORE creating/mutating DB state so broken buckets fail closed!
      let probedAt: Date | null = existing?.lastProbedAt ?? null;
      if (input.status === "active" && input.skipPreflightProbe !== true) {
        const candidate = await instantiateCandidateProvider(companyId, input, existing);
        const probeResult = await executeRoundTripProbe(companyId, candidate);
        probedAt = new Date(probeResult.probedAt);
      }

      let normalizedConfig: CompanyStorageS3Config | CompanyStorageAzureBlobConfig;
      let secretRefs: CompanyStorageS3SecretRefs | CompanyStorageAzureBlobSecretRefs;

      if (input.provider === "s3") {
        const endpoint = validateS3EndpointUrl(
          input.config.endpoint,
          options.allowInsecureLoopbackForTest,
        );
        normalizedConfig = {
          bucket: input.config.bucket.trim(),
          region: input.config.region.trim(),
          endpoint: endpoint ?? null,
          forcePathStyle: Boolean(input.config.forcePathStyle),
          keyPrefix: input.config.keyPrefix ?? "",
        };
        if (input.credentials) {
          const accessKeyIdSecretId = await upsertManagedStorageSecret(
            companyId,
            STORAGE_SECRET_KEYS.s3AccessKeyId,
            "BYOC Storage S3 Access Key ID",
            input.credentials.accessKeyId,
            actor,
          );
          const secretAccessKeySecretId = await upsertManagedStorageSecret(
            companyId,
            STORAGE_SECRET_KEYS.s3SecretAccessKey,
            "BYOC Storage S3 Secret Access Key",
            input.credentials.secretAccessKey,
            actor,
          );
          const sessionTokenSecretId = input.credentials.sessionToken
            ? await upsertManagedStorageSecret(
                companyId,
                STORAGE_SECRET_KEYS.s3SessionToken,
                "BYOC Storage S3 Session Token",
                input.credentials.sessionToken,
                actor,
              )
            : null;
          secretRefs = { accessKeyIdSecretId, secretAccessKeySecretId, sessionTokenSecretId };
        } else if (input.secretRefs) {
          await assertSecretBelongsToCompany(companyId, input.secretRefs.accessKeyIdSecretId);
          await assertSecretBelongsToCompany(companyId, input.secretRefs.secretAccessKeySecretId);
          if (input.secretRefs.sessionTokenSecretId) {
            await assertSecretBelongsToCompany(companyId, input.secretRefs.sessionTokenSecretId);
          }
          secretRefs = input.secretRefs;
        } else if (existing?.provider === "s3") {
          secretRefs = existing.secretRefs as CompanyStorageS3SecretRefs;
        } else {
          throw unprocessable("S3 credentials or secretRefs are required");
        }
      } else {
        const parsed = parseValidatedAzureContainerUrl({
          containerUrl: input.config.containerUrl,
          accountName: input.config.accountName,
          containerName: input.config.containerName,
          allowInsecureLoopbackForTest: options.allowInsecureLoopbackForTest,
        });
        normalizedConfig = {
          authMode: input.config.authMode,
          containerUrl: input.config.containerUrl.trim().replace(/\/+$/, ""),
          accountName: parsed.accountName,
          containerName: parsed.containerName,
          tenantId: input.config.tenantId ?? null,
          clientId: input.config.clientId ?? null,
          keyPrefix: input.config.keyPrefix ?? "",
        };
        if (input.config.authMode === "shared_key") {
          if (input.credentials?.accountKey) {
            const accountKeySecretId = await upsertManagedStorageSecret(
              companyId,
              STORAGE_SECRET_KEYS.azureAccountKey,
              "BYOC Storage Azure Account Key",
              input.credentials.accountKey,
              actor,
            );
            secretRefs = { accountKeySecretId, clientSecretSecretId: null };
          } else if (input.secretRefs?.accountKeySecretId) {
            await assertSecretBelongsToCompany(companyId, input.secretRefs.accountKeySecretId);
            secretRefs = {
              accountKeySecretId: input.secretRefs.accountKeySecretId,
              clientSecretSecretId: null,
            };
          } else if (
            existing?.provider === "azure_blob" &&
            (existing.secretRefs as CompanyStorageAzureBlobSecretRefs).accountKeySecretId
          ) {
            secretRefs = {
              accountKeySecretId: (existing.secretRefs as CompanyStorageAzureBlobSecretRefs)
                .accountKeySecretId,
              clientSecretSecretId: null,
            };
          } else {
            throw unprocessable("Azure Blob accountKey or accountKeySecretId is required");
          }
        } else {
          if (input.credentials?.clientSecret) {
            const clientSecretSecretId = await upsertManagedStorageSecret(
              companyId,
              STORAGE_SECRET_KEYS.azureClientSecret,
              "BYOC Storage Azure Entra Client Secret",
              input.credentials.clientSecret,
              actor,
            );
            secretRefs = { accountKeySecretId: null, clientSecretSecretId };
          } else if (input.secretRefs?.clientSecretSecretId) {
            await assertSecretBelongsToCompany(companyId, input.secretRefs.clientSecretSecretId);
            secretRefs = {
              accountKeySecretId: null,
              clientSecretSecretId: input.secretRefs.clientSecretSecretId,
            };
          } else if (
            existing?.provider === "azure_blob" &&
            (existing.secretRefs as CompanyStorageAzureBlobSecretRefs).clientSecretSecretId
          ) {
            secretRefs = {
              accountKeySecretId: null,
              clientSecretSecretId: (existing.secretRefs as CompanyStorageAzureBlobSecretRefs)
                .clientSecretSecretId,
            };
          } else {
            throw unprocessable("Azure Blob clientSecret or clientSecretSecretId is required");
          }
        }
      }

      const now = new Date();
      await db
        .insert(companyStorageBackends)
        .values({
          companyId,
          provider: input.provider,
          status: input.status,
          config: normalizedConfig,
          secretRefs,
          fallbackReadDefault: input.fallbackReadDefault,
          lastProbedAt: probedAt,
          createdByUserId: actor.userId ?? null,
          updatedByUserId: actor.userId ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [companyStorageBackends.companyId],
          set: {
            provider: input.provider,
            status: input.status,
            config: normalizedConfig,
            secretRefs,
            fallbackReadDefault: input.fallbackReadDefault,
            lastProbedAt: probedAt,
            updatedByUserId: actor.userId ?? null,
            updatedAt: now,
          },
        });

      invalidateCompanyStorageRouterCache(companyId);
      return this.getStatus(companyId, defaultProviderId);
    },

    async remove(companyId: string): Promise<{ deleted: boolean }> {
      await assertByocStorageEnabled();
      const deletedRows = await db
        .delete(companyStorageBackends)
        .where(eq(companyStorageBackends.companyId, companyId))
        .returning({ id: companyStorageBackends.id });
      invalidateCompanyStorageRouterCache(companyId);
      return { deleted: deletedRows.length > 0 };
    },

    async loadActiveProviderForCompany(
      companyId: string,
    ): Promise<ResolvedCompanyStorageBackend | null> {
      const row = await getRow(companyId);
      if (!row || row.status !== "active") return null;
      const provider = await instantiateProviderFromRow(row);
      return {
        provider,
        fallbackReadDefault: row.fallbackReadDefault,
      };
    },

    async prepareSnapshotTarget(
      rawInput: PrepareCompanyStorageSnapshotTargetInput,
    ): Promise<CompanyStorageSnapshotTarget> {
      await assertByocStorageEnabled();
      const parsed = prepareCompanyStorageSnapshotTargetSchema.parse(rawInput);
      const row = await getRow(parsed.companyId);
      if (!row || row.status !== "active") {
        throw notFound("Active company BYO storage backend not found");
      }
      const provider = await instantiateProviderFromRow(row);
      if (!provider.presignPutObject || !provider.presignGetObject) {
        throw unprocessable("Configured storage provider does not support snapshot presigning");
      }
      const objectKey = `${parsed.companyId}/computer-snapshots/${parsed.snapshotKey}`;
      const expiresInSeconds = parsed.expiresInSeconds ?? 1800;
      const [put, get] = await Promise.all([
        provider.presignPutObject({
          objectKey,
          expiresInSeconds,
          contentType: parsed.contentType ?? "application/octet-stream",
        }),
        provider.presignGetObject({
          objectKey,
          expiresInSeconds,
        }),
      ]);
      return {
        companyId: parsed.companyId,
        provider: row.provider,
        objectKey,
        backend: summarizeRow(row, options),
        put: {
          url: put.url,
          method: put.method,
          headers: put.headers,
          expiresAt: put.expiresAt.toISOString(),
        },
        get: {
          url: get.url,
          method: get.method,
          headers: get.headers,
          expiresAt: get.expiresAt.toISOString(),
        },
      };
    },
  };
}
