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
import { resolveRunEvidenceStorage } from "./run-evidence-storage.js";
import { runLogBaseRef, type RunLogHandle } from "./run-log-store.js";
import { secretService } from "./secrets.js";

export class StalePreparedCompanyStorageDeletionError extends Error {
  constructor() {
    super("Company storage backend credentials changed before deletion lock was acquired");
    this.name = "StalePreparedCompanyStorageDeletionError";
  }
}

function versionedSecretMaterialKey(secretId: string, version: number): string {
  return `${secretId}:v${version}`;
}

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
 * instance's `local_encrypted` cipher (never plaintext), keyed by `secretId:vN`.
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
    const versionKey = versionedSecretMaterialKey(entry.id, entry.latestVersion);
    if (entry.provider === "local_encrypted") {
      sealed[versionKey] = {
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
    sealed[versionKey] = {
      provider: "local_encrypted",
      material: prepared.material,
    };
  }
  return sealed;
}

/**
 * Stamps encrypted `deletionSecretMaterials` and `pendingCompanyDeletionAt`
 * inside `deleteCompany` under the `companies` `FOR NO KEY UPDATE` lock before
 * any external deletion participants or `company_secrets` deletions run. If a
 * concurrent save published new external secret references/versions after
 * `prepareCompanyStorageBackendDeletion`, throws
 * `StalePreparedCompanyStorageDeletionError` so `deleteCompany` refreshes and
 * retries before mutating state.
 */
export async function retainCompanyStorageBackendForDeletion(
  tx: Db,
  companyId: string,
  presealedByVersion?: Record<string, CompanyStorageDeletionSecretMaterial> | null,
  options: { validateOnly?: boolean } = {},
): Promise<void> {
  const [row] = await tx
    .select()
    .from(companyStorageBackends)
    .where(eq(companyStorageBackends.companyId, companyId))
    .for("update");
  if (!row) return;

  const secretIds = extractCompanyStorageReferencedSecretIds(row);
  const materials: Record<string, CompanyStorageDeletionSecretMaterial> = {
    ...(row.deletionSecretMaterials ?? {}),
  };

  if (secretIds.length > 0) {
    const currentSecrets = await tx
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
      .where(
        and(
          eq(companySecrets.companyId, companyId),
          inArray(companySecrets.id, secretIds),
        ),
      );
    const secretById = new Map(currentSecrets.map((s) => [s.id, s]));

    for (const secretId of secretIds) {
      const live = secretById.get(secretId);
      if (!live) {
        if (materials[secretId]) continue;
        throw new StalePreparedCompanyStorageDeletionError();
      }
      if (live.provider === "local_encrypted") {
        materials[secretId] = {
          provider: "local_encrypted",
          material: live.material,
        };
        continue;
      }
      const presealed =
        presealedByVersion?.[versionedSecretMaterialKey(live.id, live.latestVersion)];
      if (!presealed) {
        throw new StalePreparedCompanyStorageDeletionError();
      }
      materials[secretId] = presealed;
    }
  }

  if (options.validateOnly) return;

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
  const mirrorPrefix =
    (process.env.RUN_LOG_S3_PREFIX?.trim() || "run-logs").replace(/\/+$/, "") || "run-logs";
  const evidencePrefix =
    (resolveRunEvidenceStorage()?.keyPrefix || "run-logs").replace(/\/+$/, "") || "run-logs";
  await provider
    .deleteObject({ objectKey: `${companyId}/${mirrorPrefix}/${tail}.ndjson`, signal })
    .catch((err: unknown) => {
      const status = (err as { status?: number; statusCode?: number; code?: string; name?: string }) ?? {};
      if (status.status === 404 || status.statusCode === 404 || status.code === "NoSuchKey" || status.name === "NoSuchKey") {
        return;
      }
      throw err;
    });
  if (provider.putObjectConditional && provider.listObjects) {
    for (const ref of [base, `${base}.archive`]) {
      await provider
        .deleteObject({
          objectKey: `${companyId}/${evidencePrefix}/segments-v1/${ref}/pending-default-migration-v1.json`,
          signal,
        })
        .catch(() => {});
      const journal = createObjectByteJournal({
        provider,
        prefix: `${companyId}/${evidencePrefix}/segments-v1/${ref}`,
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
