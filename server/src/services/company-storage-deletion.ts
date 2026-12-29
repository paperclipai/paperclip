import { and, eq, inArray, sql } from "drizzle-orm";
import {
  companySecrets,
  companySecretVersions,
  companyStorageBackends,
  executionWorkspaceRestorePoints,
  storedObjectDeletions,
  type CompanyStorageBackendRow,
  type CompanyStorageDeletionSecretMaterial,
  type Db,
} from "@paperclipai/db";
import type {
  CompanyStorageAzureBlobSecretRefs,
  CompanyStorageS3SecretRefs,
} from "@paperclipai/shared";
import { localEncryptedProvider } from "../secrets/local-encrypted-provider.js";
import { createStorageService } from "../storage/service.js";
import type { DeleteObjectInput, StorageProvider } from "../storage/types.js";
import { companyStorageBackendsService } from "./company-storage-backends.js";
import { instanceSettingsService } from "./instance-settings.js";
import { createObjectByteJournal } from "./object-byte-journal.js";
import { runLogBaseRef, type RunLogHandle } from "./run-log-store.js";
import { secretService } from "./secrets.js";

export function extractCompanyStorageReferencedSecretIds(
  row: Pick<CompanyStorageBackendRow, "provider" | "secretRefs">,
): string[] {
  if (row.provider === "s3") {
    const refs = row.secretRefs as CompanyStorageS3SecretRefs;
    return [
      refs.accessKeyIdSecretId,
      refs.secretAccessKeySecretId,
      ...(refs.sessionTokenSecretId ? [refs.sessionTokenSecretId] : []),
    ].filter(Boolean);
  }
  const refs = row.secretRefs as CompanyStorageAzureBlobSecretRefs;
  return [
    ...(refs.accountKeySecretId ? [refs.accountKeySecretId] : []),
    ...(refs.clientSecretSecretId ? [refs.clientSecretSecretId] : []),
  ].filter(Boolean);
}

/**
 * Runs outside the `deleteCompany` transaction so any external secret provider
 * (AWS Secrets Manager / GCP / Vault) is resolved before `company_secrets` and
 * `company_secret_provider_configs` are removed, and re-sealed with the
 * instance's `local_encrypted` cipher (never plaintext).
 */
export async function prepareCompanyStorageBackendDeletion(
  db: Db,
  companyId: string,
): Promise<Record<string, CompanyStorageDeletionSecretMaterial> | null> {
  const [row] = await db
    .select()
    .from(companyStorageBackends)
    .where(eq(companyStorageBackends.companyId, companyId));
  if (!row) return null;

  const secretIds = extractCompanyStorageReferencedSecretIds(row);
  if (secretIds.length === 0) return {};

  const secretRows = await db
    .select({
      id: companySecrets.id,
      provider: companySecrets.provider,
      latestVersion: companySecrets.latestVersion,
      material: companySecretVersions.material,
    })
    .from(companySecrets)
    .innerJoin(
      companySecretVersions,
      and(
        eq(companySecretVersions.secretId, companySecrets.id),
        eq(companySecretVersions.version, companySecrets.latestVersion),
      ),
    )
    .where(and(eq(companySecrets.companyId, companyId), inArray(companySecrets.id, secretIds)));

  const secretsSvc = secretService(db);
  const sealed: Record<string, CompanyStorageDeletionSecretMaterial> = {};
  for (const entry of secretRows) {
    if (entry.provider === "local_encrypted") {
      sealed[entry.id] = {
        provider: "local_encrypted",
        material: entry.material,
      };
      continue;
    }
    const plaintext = await secretsSvc.resolveSecretValue(companyId, entry.id, "latest", {
      accessContext: {
        consumerType: "system",
        consumerId: "company_storage_backend_deletion",
        actorType: "system",
        actorId: null,
      },
    });
    const prepared = await localEncryptedProvider.createVersion({ value: plaintext });
    sealed[entry.id] = {
      provider: "local_encrypted",
      material: prepared.material,
    };
  }
  return sealed;
}

/**
 * Stamps encrypted `deletionSecretMaterials` and `pendingCompanyDeletionAt`
 * inside `deleteCompany` before `company_secrets` are deleted so queued async
 * object, run-log, and git restore-point deletions can authenticate against
 * the deleted company's BYO bucket.
 */
export async function retainCompanyStorageBackendForDeletion(
  tx: Db,
  companyId: string,
  presealed?: Record<string, CompanyStorageDeletionSecretMaterial> | null,
): Promise<void> {
  const [row] = await tx
    .select()
    .from(companyStorageBackends)
    .where(eq(companyStorageBackends.companyId, companyId));
  if (!row) return;

  const secretIds = extractCompanyStorageReferencedSecretIds(row);
  const materials: Record<string, CompanyStorageDeletionSecretMaterial> = {
    ...(row.deletionSecretMaterials ?? {}),
    ...(presealed ?? {}),
  };

  if (secretIds.length > 0) {
    const localRows = await tx
      .select({
        id: companySecrets.id,
        material: companySecretVersions.material,
      })
      .from(companySecrets)
      .innerJoin(
        companySecretVersions,
        and(
          eq(companySecretVersions.secretId, companySecrets.id),
          eq(companySecretVersions.version, companySecrets.latestVersion),
        ),
      )
      .where(
        and(
          eq(companySecrets.companyId, companyId),
          eq(companySecrets.provider, "local_encrypted"),
          inArray(companySecrets.id, secretIds),
        ),
      );
    for (const entry of localRows) {
      materials[entry.id] = {
        provider: "local_encrypted",
        material: entry.material,
      };
    }
  }

  const now = new Date();
  await tx
    .update(companyStorageBackends)
    .set({
      deletionSecretMaterials: materials,
      pendingCompanyDeletionAt: row.pendingCompanyDeletionAt ?? now,
      updatedAt: now,
    })
    .where(eq(companyStorageBackends.id, row.id));
}

/**
 * Removes a tombstoned `company_storage_backends` row once all queued
 * `stored_object_deletions` and non-deleted `execution_workspace_restore_points`
 * for the deleted company have drained.
 */
export async function settleDeletedCompanyStorageBackend(
  dbOrTx: Db,
  companyId: string,
): Promise<boolean> {
  const deleted = await dbOrTx.execute<{ id: string }>(sql`
    delete from ${companyStorageBackends}
    where ${companyStorageBackends.companyId} = ${companyId}
      and ${companyStorageBackends.pendingCompanyDeletionAt} is not null
      and not exists (
        select 1 from ${storedObjectDeletions} s
        where s.company_id = ${companyId}
      )
      and not exists (
        select 1 from ${executionWorkspaceRestorePoints} r
        where r.company_id = ${companyId} and r.status <> 'deleted'
      )
    returning id
  `);
  return deleted.length > 0;
}

async function resolveTombstonedBackendProviderWhenFeatureDisabled(
  db: Db,
  companyId: string,
): Promise<StorageProvider | null> {
  const experimental = await instanceSettingsService(db).getExperimental();
  if (experimental.enableByocStorage === true) {
    // Active router already resolves tombstoned backends when enableByocStorage is true.
    return null;
  }
  const descriptors = await companyStorageBackendsService(db, {
    allowInsecureLoopbackForTest:
      process.env.NODE_ENV === "test" || Boolean(process.env.VITEST),
  }).loadActiveProviderGenerationsForCompanies([companyId], {
    includeTombstonedWhenDisabled: true,
  });
  const descriptor = descriptors.get(companyId) ?? null;
  return descriptor ? descriptor.buildProvider() : null;
}

export async function deleteTombstonedCompanyObjectWhenFeatureDisabled(
  db: Db,
  companyId: string,
  objectKey: string,
  deleteOptions?: Pick<DeleteObjectInput, "signal" | "allVersions">,
): Promise<void> {
  const provider = await resolveTombstonedBackendProviderWhenFeatureDisabled(db, companyId);
  if (!provider) return;
  const svc = createStorageService(provider);
  await svc.deleteObject(companyId, objectKey, deleteOptions);
  if (!deleteOptions?.allVersions) {
    const head = await svc.headObject(companyId, objectKey, { signal: deleteOptions?.signal });
    if (head.exists) {
      throw new Error("tombstoned_byo_object_still_present");
    }
  }
}

export async function deleteTombstonedCompanyRunLogWhenFeatureDisabled(
  db: Db,
  companyId: string,
  handle: RunLogHandle,
  signal?: AbortSignal,
): Promise<void> {
  const provider = await resolveTombstonedBackendProviderWhenFeatureDisabled(db, companyId);
  if (!provider) return;
  const base = runLogBaseRef(handle);
  const slash = base.indexOf("/");
  const tail = slash > 0 ? base.slice(slash + 1) : base;
  const prefix = process.env.RUN_LOG_S3_PREFIX?.trim() || "run-logs";
  await provider
    .deleteObject({ objectKey: `${companyId}/${prefix}/${tail}.ndjson`, signal })
    .catch((err: unknown) => {
      const status = (err as { status?: number; statusCode?: number; code?: string; name?: string }) ?? {};
      if (status.status === 404 || status.statusCode === 404 || status.code === "NoSuchKey" || status.name === "NoSuchKey") {
        return;
      }
      throw err;
    });
  if (provider.putObjectConditional && provider.listObjects) {
    for (const ref of [base, `${base}.archive`]) {
      const journal = createObjectByteJournal({
        provider,
        prefix: `${companyId}/${prefix}/segments-v1/${ref}`,
      });
      if ((await journal.head(signal)) !== null) {
        await journal.remove(signal);
      }
    }
  }
}

export async function resolveTombstonedCompanyStorageSecret(
  row: Pick<CompanyStorageBackendRow, "deletionSecretMaterials">,
  secretId: string,
): Promise<string | null> {
  const snapshot = row.deletionSecretMaterials?.[secretId];
  if (!snapshot) return null;
  return localEncryptedProvider.resolveVersion({
    material: snapshot.material,
    externalRef: null,
  });
}
