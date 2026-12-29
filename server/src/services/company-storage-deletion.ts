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
import { invalidateCompanyStorageRouterCache } from "../storage/company-storage-router.js";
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
  if (deleted.length > 0) {
    invalidateCompanyStorageRouterCache(companyId);
    return true;
  }
  return false;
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
