import { createHash } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import {
  inspectDurablePrpCheckpointHeader,
  type DurablePrpCheckpoint,
  type DurableRecoveryIdentity,
} from "../../vendor/paperclip-runner/index.js";
import {
  createLocalEncryptedCipher,
  deriveLocalEncryptedInstanceSecret,
} from "../../secrets/local-encrypted-provider.js";

export type UpgradeHeaderBinding = {
  companyId: string;
  issueId: string;
  runId: string;
};

const localWrittenUpgradeHeaders = new Map<
  string,
  {
    headerCiphertext: string;
    runnerInstanceId: string;
    normalizedSessionId: string;
  }
>();
const MAX_LOCAL_WRITTEN_UPGRADE_HEADERS = 512;

export function recordLocalUpgradeHeader(
  owner: UpgradeHeaderBinding,
  checkpoint: DurablePrpCheckpoint,
  changed: ReadonlyArray<{ part: string; material: Record<string, unknown> }>,
): void {
  const key = `${owner.companyId}:${owner.issueId}:${owner.runId}`;
  if (checkpoint.removedRecords.includes("header") && !checkpoint.changedRecords.has("header")) {
    localWrittenUpgradeHeaders.delete(key);
    return;
  }
  const headerEntry = changed.find((entry) => entry.part === "header");
  const headerCiphertext =
    typeof headerEntry?.material?.ciphertext === "string"
      ? headerEntry.material.ciphertext
      : (localWrittenUpgradeHeaders.get(key)?.headerCiphertext ?? null);
  if (!headerCiphertext) return;
  if (
    localWrittenUpgradeHeaders.size >= MAX_LOCAL_WRITTEN_UPGRADE_HEADERS &&
    !localWrittenUpgradeHeaders.has(key)
  ) {
    const oldest = localWrittenUpgradeHeaders.keys().next().value;
    if (oldest !== undefined) localWrittenUpgradeHeaders.delete(oldest);
  }
  localWrittenUpgradeHeaders.set(key, {
    headerCiphertext,
    runnerInstanceId: checkpoint.recoveryEvidence.runnerInstanceId,
    normalizedSessionId: checkpoint.recoveryEvidence.normalizedSessionId,
  });
}

export function readLocalWrittenUpgradeHeader(binding: UpgradeHeaderBinding): {
  headerCiphertext: string;
  runnerInstanceId: string;
  normalizedSessionId: string;
} | null {
  return localWrittenUpgradeHeaders.get(`${binding.companyId}:${binding.issueId}:${binding.runId}`) ?? null;
}

export function clearLocalWrittenUpgradeHeader(binding: UpgradeHeaderBinding): void {
  localWrittenUpgradeHeaders.delete(`${binding.companyId}:${binding.issueId}:${binding.runId}`);
}

export type HeaderPartSyncDecryptor = (
  cipher: ReturnType<typeof createLocalEncryptedCipher>,
  binding: UpgradeHeaderBinding,
  material: Record<string, unknown>,
) => string;

/** The only header fields that rollout evidence compares, and that a memo keeps. */
export type NativeRunnerUpgradeHeaderIdentity = Pick<
  DurableRecoveryIdentity,
  "runId" | "runnerInstanceId" | "normalizedSessionId" | "environmentLeaseId"
>;

const upgradeHeaderIdentity = (
  identity: DurableRecoveryIdentity | null,
): NativeRunnerUpgradeHeaderIdentity | null =>
  identity && {
    runId: identity.runId,
    runnerInstanceId: identity.runnerInstanceId,
    normalizedSessionId: identity.normalizedSessionId,
    environmentLeaseId: identity.environmentLeaseId,
  };

/** One read of header evidence. `known` is a JSON object from binding to the row
 * revision this read answers without the material. Call `finish` after a completed read. */
export type NativeRunnerUpgradeHeaderRead = {
  readonly known: string;
  inspect(
    binding: UpgradeHeaderBinding,
    revision: string,
    material: Record<string, unknown> | null,
  ): NativeRunnerUpgradeHeaderIdentity | null;
  finish(): void;
};

/** PostgreSQL writes a new row version, with a new xmin or ctid, for every change to
 * a row, so an unchanged revision means unchanged material. The write time and stored
 * size are included so that no single field carries that guarantee. */
export function nativeRunnerCheckpointRevisionSql(checkpoint: SQL) {
  return sql`${checkpoint}.xmin::text || ':' || ${checkpoint}.ctid::text
    || ':' || (extract(epoch from ${checkpoint}.updated_at) * 1000000)::bigint::text
    || ':' || pg_column_size(${checkpoint}.material)::text`;
}

/** `material` must already be null for a row the reader will not inspect. The statement
 * that reads a run sends its header's material only for a revision the read does not know. */
export function nativeRunnerUpgradeHeaderSql(
  read: Pick<NativeRunnerUpgradeHeaderRead, "known">,
  row: { companyId: SQL; issueId: SQL; runId: SQL; revision: SQL; material: SQL },
) {
  return {
    join: sql`left join jsonb_each_text(${read.known}::jsonb) as known_header(binding, revision)
      on known_header.binding = ${row.companyId}::text || '/' || ${row.issueId}::text || '/' || ${row.runId}::text`,
    revision: sql`case when ${row.material} is not null then ${row.revision} end`,
    material: sql`case when ${row.revision} is distinct from known_header.revision then ${row.material} end`,
  };
}

/** A digest of a value derived from the secrets key for this purpose alone. It opens nothing. */
function upgradeHeaderKeyIdentity(): string | null {
  try {
    return createHash("sha256")
      .update(
        deriveLocalEncryptedInstanceSecret("native-runner-upgrade-header-memo", process.env, {
          allowCreate: false,
        }),
      )
      .digest("hex");
  } catch {
    return null;
  }
}

export function createUpgradeHeaderInspector(decryptHeaderPartSync: HeaderPartSyncDecryptor) {
  const inspectUpgradeHeaderMaterial = (
    binding: UpgradeHeaderBinding,
    material: Record<string, unknown>,
  ) => {
    let contents: string;
    try {
      contents = decryptHeaderPartSync(createLocalEncryptedCipher("read"), binding, material);
    } catch {
      return { decrypted: false as const, identity: null };
    }
    return { decrypted: true as const, identity: inspectDurablePrpCheckpointHeader(contents) };
  };

  const inspectNativeRunnerUpgradeHeader = (
    binding: UpgradeHeaderBinding,
    material: Record<string, unknown>,
  ) => inspectUpgradeHeaderMaterial(binding, material).identity;

  const directNativeRunnerUpgradeHeaderRead = (): NativeRunnerUpgradeHeaderRead => ({
    known: "{}",
    finish() {},
    inspect: (binding, _revision, material) =>
      material ? upgradeHeaderIdentity(inspectNativeRunnerUpgradeHeader(binding, material)) : null,
  });

  const createNativeRunnerUpgradeHeaderMemo = (
    limits: { maxEntries?: number; maxBytes?: number } = {},
  ) => {
    const maxEntries = limits.maxEntries ?? 1_200;
    const maxBytes = limits.maxBytes ?? 1024 * 1024;
    type Answer = { revision: string; identity: NativeRunnerUpgradeHeaderIdentity | null };
    const entries = new Map<string, Answer & { keyIdentity: string; bytes: number }>();
    let bytes = 0;
    const forget = (key: string) => {
      const entry = entries.get(key);
      if (entry && entries.delete(key)) bytes -= entry.bytes;
    };
    return {
      get size() {
        return entries.size;
      },
      get bytes() {
        return bytes;
      },
      read(): NativeRunnerUpgradeHeaderRead {
        let keyIdentity = entries.size ? upgradeHeaderKeyIdentity() : undefined;
        const usable = new Map([...entries].filter(([, entry]) => entry.keyIdentity === keyIdentity));
        const reused = new Set<string>();
        const decrypted = new Map<string, Answer>();
        let keyChanged = false;
        const sameKey = () => {
          const now = upgradeHeaderKeyIdentity();
          if (keyIdentity === undefined) keyIdentity = now;
          const same = now !== null && now === keyIdentity;
          if (!same) keyChanged = true;
          return same;
        };
        return {
          known: JSON.stringify(
            Object.fromEntries([...usable].map(([key, entry]) => [key, entry.revision])),
          ),
          inspect(binding, revision, material) {
            const key = `${binding.companyId}/${binding.issueId}/${binding.runId}`;
            if (!material) {
              const entry = usable.get(key);
              if (entry?.revision !== revision || !sameKey()) return null;
              reused.add(key);
              return entry.identity;
            }
            const before = sameKey();
            const result = inspectUpgradeHeaderMaterial(binding, material);
            const identity = upgradeHeaderIdentity(result.identity);
            if (result.decrypted && before && sameKey()) decrypted.set(key, { revision, identity });
            else decrypted.delete(key);
            return identity;
          },
          finish() {
            const current = keyChanged || !keyIdentity ? null : keyIdentity;
            for (const [key, entry] of entries) {
              if (!reused.has(key) || entry.keyIdentity !== current) forget(key);
            }
            for (const [key, answer] of current ? decrypted : []) {
              const size =
                2 *
                (key.length +
                  answer.revision.length +
                  current!.length +
                  Object.values(answer.identity ?? {}).reduce((sum, value) => sum + value.length, 0));
              forget(key);
              entries.set(key, { ...answer, keyIdentity: current!, bytes: size });
              bytes += size;
            }
            for (const key of entries.keys()) {
              if (entries.size <= maxEntries && bytes <= maxBytes) break;
              forget(key);
            }
          },
        };
      },
    };
  };

  return {
    inspectNativeRunnerUpgradeHeader,
    directNativeRunnerUpgradeHeaderRead,
    createNativeRunnerUpgradeHeaderMemo,
  };
}
