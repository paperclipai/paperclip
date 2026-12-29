import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  companies,
  companySecrets,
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
  type CompanyStorageBackendGenerationDescriptor,
  invalidateCompanyStorageRouterCache,
  type ResolvedCompanyStorageBackend,
} from "../storage/company-storage-router.js";
import {
  extractCompanyStorageReferencedSecretIds,
  resolveTombstonedCompanyStorageSecret,
} from "./company-storage-deletion.js";
import { createS3StorageProvider } from "../storage/s3-provider.js";
import type { StorageProvider } from "../storage/types.js";
import { instanceSettingsService } from "./instance-settings.js";
import {
  resolveApprovedRemoteHttpAddresses,
  type RemoteHttpEndpointLookup,
} from "./remote-http-endpoint-guard.js";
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
  dnsLookupForTest?: RemoteHttpEndpointLookup;
}

function parseS3EndpointSyntax(
  endpoint: string | null | undefined,
  allowInsecureLoopbackForTest?: boolean,
): URL | undefined {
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
      parsed.hostname.endsWith(".localhost") ||
      parsed.hostname.endsWith(".local") ||
      parsed.hostname.endsWith(".internal"))
  ) {
    throw unprocessable("S3 endpoint host is not permitted");
  }
  return parsed;
}

async function validateAndResolveS3EndpointUrl(
  endpoint: string | null | undefined,
  options?: CompanyStorageBackendsServiceOptions,
): Promise<string | undefined> {
  const parsed = parseS3EndpointSyntax(endpoint, options?.allowInsecureLoopbackForTest);
  if (!parsed) return undefined;
  const allowPrivateNetwork =
    options?.allowInsecureLoopbackForTest === true && process.env.NODE_ENV !== "production";
  await resolveApprovedRemoteHttpAddresses(
    parsed,
    {
      allowPrivateNetwork,
      lookup: options?.dnsLookupForTest,
    },
    (message, code) => unprocessable(`S3 endpoint rejected (${code}): ${message}`, { code }),
  );
  return parsed.toString().replace(/\/+$/, "");
}

async function readBoundedStreamToBuffer(stream: Readable, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        stream.destroy();
        throw new Error(`Probe response exceeded maximum expected size of ${maxBytes} bytes`);
      }
      chunks.push(buf);
    }
  } catch (err) {
    stream.destroy();
    throw err;
  }
  return Buffer.concat(chunks);
}

function summarizeRow(
  row: CompanyStorageBackendRow,
  options?: CompanyStorageBackendsServiceOptions,
): CompanyStorageBackendSummary {
  const base = {
    id: row.id,
    companyId: row.companyId,
    status: row.status,
    fallbackReadDefault: row.fallbackReadDefault,
    lastProbedAt: row.lastProbedAt ? row.lastProbedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
  if (row.provider === "s3") {
    const cfg = row.config as CompanyStorageS3Config;
    const refs = row.secretRefs as CompanyStorageS3SecretRefs;
    return {
      ...base,
      provider: "s3",
      config: { bucket: cfg.bucket, region: cfg.region, endpoint: cfg.endpoint ?? null, forcePathStyle: Boolean(cfg.forcePathStyle), keyPrefix: cfg.keyPrefix ?? "" },
      configuredCredentials: {
        hasAccessKeyId: Boolean(refs?.accessKeyIdSecretId),
        hasSecretAccessKey: Boolean(refs?.secretAccessKeySecretId),
        hasSessionToken: Boolean(refs?.sessionTokenSecretId),
      },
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
    ...base,
    provider: "azure_blob",
    config: { authMode: cfg.authMode, containerUrl: cfg.containerUrl, accountName: parsed.accountName, containerName: parsed.containerName, tenantId: cfg.tenantId ?? null, clientId: cfg.clientId ?? null, keyPrefix: cfg.keyPrefix ?? "" },
    configuredCredentials: cfg.authMode === "shared_key"
      ? { hasAccountKey: Boolean(refs?.accountKeySecretId) }
      : { hasClientSecret: Boolean(refs?.clientSecretSecretId) },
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
      .where(
        and(
          eq(companyStorageBackends.companyId, companyId),
          isNull(companyStorageBackends.pendingCompanyDeletionAt),
        ),
      );
    return row ?? null;
  }

  async function resolveCompanySecret(
    rowOrCompanyId: CompanyStorageBackendRow | string,
    secretId: string,
  ): Promise<string> {
    const companyId =
      typeof rowOrCompanyId === "string" ? rowOrCompanyId : rowOrCompanyId.companyId;
    const row = typeof rowOrCompanyId === "string" ? null : rowOrCompanyId;
    if (row && row.pendingCompanyDeletionAt !== null) {
      const tombstoned = await resolveTombstonedCompanyStorageSecret(row, secretId);
      if (tombstoned !== null) return tombstoned;
    }
    try {
      return await secretsSvc.resolveSecretValue(companyId, secretId, "latest", {
        accessContext: {
          consumerType: "system",
          consumerId: "company_storage_backend",
          actorType: "system",
          actorId: null,
        },
      });
    } catch (err) {
      if (row) {
        const tombstoned = await resolveTombstonedCompanyStorageSecret(row, secretId);
        if (tombstoned !== null) return tombstoned;
      }
      throw err;
    }
  }

  async function assertSecretBelongsToCompany(companyId: string, secretId: string): Promise<void> {
    const secret = await secretsSvc.getById(secretId);
    if (!secret || secret.companyId !== companyId || secret.status !== "active") {
      throw unprocessable("Referenced company secret was not found or is inactive", {
        code: "invalid_storage_secret_ref",
      });
    }
  }

  async function stageManagedStorageSecret(
    companyId: string,
    baseKey: string,
    label: string,
    value: string,
    revisionSuffix: string,
    actor?: { userId?: string | null },
  ): Promise<string> {
    // Stage each credential update into a fresh revision-scoped secret reference
    // rather than rotating secrets currently referenced by an active backend row.
    const created = await secretsSvc.create(
      companyId,
      {
        name: `${label} (${revisionSuffix})`,
        key: `${baseKey}_${revisionSuffix}`,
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
      const [endpoint, accessKeyId, secretAccessKey, sessionToken] = await Promise.all([
        validateAndResolveS3EndpointUrl(cfg.endpoint, options),
        resolveCompanySecret(row, refs.accessKeyIdSecretId),
        resolveCompanySecret(row, refs.secretAccessKeySecretId),
        refs.sessionTokenSecretId
          ? resolveCompanySecret(row, refs.sessionTokenSecretId)
          : Promise.resolve(undefined),
      ]);
      return createS3StorageProvider({
        bucket: cfg.bucket,
        region: cfg.region,
        endpoint,
        prefix: cfg.keyPrefix,
        forcePathStyle: cfg.forcePathStyle,
        guardCustomEndpointSsrf: Boolean(endpoint),
        allowInsecureLoopbackForTest: options.allowInsecureLoopbackForTest,
        dnsLookupForTest: options.dnsLookupForTest,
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
      const accountKey = await resolveCompanySecret(row, refs.accountKeySecretId);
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
    const clientSecret = await resolveCompanySecret(row, refs.clientSecretSecretId);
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
      const endpoint = await validateAndResolveS3EndpointUrl(
        input.config.endpoint,
        options,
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
        guardCustomEndpointSsrf: Boolean(endpoint),
        allowInsecureLoopbackForTest: options.allowInsecureLoopbackForTest,
        dnsLookupForTest: options.dnsLookupForTest,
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
      if (readBack.contentLength !== undefined && readBack.contentLength > payload.byteLength) {
        readBack.stream.destroy();
        throw new Error(
          `Probe response content-length ${readBack.contentLength} exceeded expected ${payload.byteLength} bytes`,
        );
      }
      const actualBytes = await readBoundedStreamToBuffer(readBack.stream, payload.byteLength);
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
      const [companyRow] = await db
        .select({ id: companies.id })
        .from(companies)
        .where(eq(companies.id, companyId));
      if (!companyRow) {
        throw notFound("Company not found");
      }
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
      const revisionSuffix = randomUUID().replace(/-/g, "").slice(0, 12);

      if (input.provider === "s3") {
        const endpoint = await validateAndResolveS3EndpointUrl(
          input.config.endpoint,
          options,
        );
        normalizedConfig = {
          bucket: input.config.bucket.trim(),
          region: input.config.region.trim(),
          endpoint: endpoint ?? null,
          forcePathStyle: Boolean(input.config.forcePathStyle),
          keyPrefix: input.config.keyPrefix ?? "",
        };
        if (input.credentials) {
          const accessKeyIdSecretId = await stageManagedStorageSecret(
            companyId,
            STORAGE_SECRET_KEYS.s3AccessKeyId,
            "BYOC Storage S3 Access Key ID",
            input.credentials.accessKeyId,
            revisionSuffix,
            actor,
          );
          const secretAccessKeySecretId = await stageManagedStorageSecret(
            companyId,
            STORAGE_SECRET_KEYS.s3SecretAccessKey,
            "BYOC Storage S3 Secret Access Key",
            input.credentials.secretAccessKey,
            revisionSuffix,
            actor,
          );
          const sessionTokenSecretId = input.credentials.sessionToken
            ? await stageManagedStorageSecret(
                companyId,
                STORAGE_SECRET_KEYS.s3SessionToken,
                "BYOC Storage S3 Session Token",
                input.credentials.sessionToken,
                revisionSuffix,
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
            const accountKeySecretId = await stageManagedStorageSecret(
              companyId,
              STORAGE_SECRET_KEYS.azureAccountKey,
              "BYOC Storage Azure Account Key",
              input.credentials.accountKey,
              revisionSuffix,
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
            const clientSecretSecretId = await stageManagedStorageSecret(
              companyId,
              STORAGE_SECRET_KEYS.azureClientSecret,
              "BYOC Storage Azure Entra Client Secret",
              input.credentials.clientSecret,
              revisionSuffix,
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
      await db.transaction(async (tx) => {
        // Serialize backend publication with deleteCompany (which locks companies
        // FOR NO KEY UPDATE before snapshotting deletion credentials) and reject
        // saves once company deletion has started or committed.
        const [liveCompany] = await tx
          .select({ id: companies.id })
          .from(companies)
          .where(eq(companies.id, companyId))
          .for("no key update");
        if (!liveCompany) {
          throw notFound("Company not found");
        }
        const upserted = await tx
          .insert(companyStorageBackends)
          .values({
            companyId,
            provider: input.provider,
            status: input.status,
            config: normalizedConfig,
            secretRefs,
            deletionSecretMaterials: null,
            pendingCompanyDeletionAt: null,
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
            setWhere: isNull(companyStorageBackends.pendingCompanyDeletionAt),
          })
          .returning({ id: companyStorageBackends.id });
        if (upserted.length === 0) {
          throw notFound("Company is being deleted");
        }
      });

      invalidateCompanyStorageRouterCache(companyId);
      return this.getStatus(companyId, defaultProviderId);
    },

    async remove(companyId: string): Promise<{ deleted: boolean }> {
      await assertByocStorageEnabled();
      const deletedRows = await db.transaction(async (tx) => {
        const [liveCompany] = await tx
          .select({ id: companies.id })
          .from(companies)
          .where(eq(companies.id, companyId))
          .for("no key update");
        if (!liveCompany) {
          throw notFound("Company not found");
        }
        return tx
          .delete(companyStorageBackends)
          .where(
            and(
              eq(companyStorageBackends.companyId, companyId),
              isNull(companyStorageBackends.pendingCompanyDeletionAt),
            ),
          )
          .returning({ id: companyStorageBackends.id });
      });
      invalidateCompanyStorageRouterCache(companyId);
      return { deleted: deletedRows.length > 0 };
    },

    async loadActiveProviderGenerationsForCompanies(
      companyIds: readonly string[],
      loadOptions?: { includeTombstonedWhenDisabled?: boolean },
    ): Promise<Map<string, CompanyStorageBackendGenerationDescriptor | null>> {
      const uniqueCompanyIds = [...new Set(companyIds.filter(Boolean))];
      const result = new Map<string, CompanyStorageBackendGenerationDescriptor | null>();
      for (const cid of uniqueCompanyIds) result.set(cid, null);
      if (uniqueCompanyIds.length === 0) return result;

      const experimental = await instanceSettings.getExperimental();
      const byocEnabled = experimental.enableByocStorage === true;
      if (!byocEnabled && loadOptions?.includeTombstonedWhenDisabled !== true) {
        return result;
      }

      const rows = await db
        .select()
        .from(companyStorageBackends)
        .where(inArray(companyStorageBackends.companyId, uniqueCompanyIds));
      const eligibleRows = rows.filter(
        (row) =>
          row.pendingCompanyDeletionAt !== null ||
          (byocEnabled && row.status === "active"),
      );
      if (eligibleRows.length === 0) return result;

      const liveSecretIds = [
        ...new Set(
          eligibleRows
            .filter((row) => row.pendingCompanyDeletionAt === null)
            .flatMap((row) => extractCompanyStorageReferencedSecretIds(row)),
        ),
      ];
      const secretMetaRows =
        liveSecretIds.length > 0
          ? await db
              .select({
                id: companySecrets.id,
                companyId: companySecrets.companyId,
                latestVersion: companySecrets.latestVersion,
                status: companySecrets.status,
                updatedAt: companySecrets.updatedAt,
              })
              .from(companySecrets)
              .where(inArray(companySecrets.id, liveSecretIds))
          : [];
      const secretsByCompany = new Map<string, typeof secretMetaRows>();
      for (const s of secretMetaRows) {
        let bucket = secretsByCompany.get(s.companyId);
        if (!bucket) {
          bucket = [];
          secretsByCompany.set(s.companyId, bucket);
        }
        bucket.push(s);
      }

      for (const row of eligibleRows) {
        const isTombstoned = row.pendingCompanyDeletionAt !== null;
        const referencedIds = new Set(extractCompanyStorageReferencedSecretIds(row));
        const companySecretsMeta = (secretsByCompany.get(row.companyId) ?? []).filter((s) =>
          referencedIds.has(s.id),
        );
        const secretFingerprint = isTombstoned
          ? `tombstoned:${row.pendingCompanyDeletionAt!.getTime()}`
          : companySecretsMeta
              .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
              .map((s) => `${s.id}:${s.status}:v${s.latestVersion}:${s.updatedAt.getTime()}`)
              .join("|");
        const fallbackReadDefault = isTombstoned ? true : row.fallbackReadDefault;
        const generationKey = createHash("sha256")
          .update(
            JSON.stringify([
              row.companyId,
              row.id,
              row.provider,
              row.status,
              fallbackReadDefault,
              row.updatedAt.getTime(),
              row.config,
              row.secretRefs,
              secretFingerprint,
            ]),
          )
          .digest("hex");
        result.set(row.companyId, {
          generationKey,
          providerId: row.provider,
          fallbackReadDefault,
          buildProvider: () => instantiateProviderFromRow(row),
        });
      }
      return result;
    },

    async loadActiveProviderGenerationForCompany(
      companyId: string,
    ): Promise<CompanyStorageBackendGenerationDescriptor | null> {
      const batch = await this.loadActiveProviderGenerationsForCompanies([companyId]);
      return batch.get(companyId) ?? null;
    },

    async loadActiveProviderForCompany(
      companyId: string,
    ): Promise<ResolvedCompanyStorageBackend | null> {
      const descriptor = await this.loadActiveProviderGenerationForCompany(companyId);
      if (!descriptor) return null;
      const provider = await descriptor.buildProvider();
      return {
        provider,
        fallbackReadDefault: descriptor.fallbackReadDefault,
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
