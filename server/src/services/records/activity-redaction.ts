import type { Request } from "express";
import { and, eq, inArray } from "drizzle-orm";
import {
  recordDatabasePermissions,
  recordDatabases,
  records,
  type Db,
  type RecordDatabasePermissionRow,
} from "@paperclipai/db";
import { authorizationService } from "../authorization.js";
import {
  evaluateEffectivePermissions,
  isUuid,
  resolveRecordServiceActorFromAuthorizationActor,
  sanitizeAuthorizationActorForRecords,
  type RecordServiceActor,
} from "./common.js";
import {
  isHigherTrustAgentForQuarantineRedaction,
  isLowTrustRecordScopeAllowed,
  shouldRedactQuarantinedRecordForActor,
} from "./trust-policy.js";

const RECORD_ACTIVITY_ENTITY_TYPES = new Set([
  "record",
  "record_database",
  "record_column",
  "record_view",
]);

function redactRecordActivityDetails(
  details: Record<string, unknown> | null,
): Record<string, unknown> {
  const sourceIssueId =
    details && typeof details.sourceIssueId === "string"
      ? details.sourceIssueId
      : undefined;
  return sourceIssueId
    ? { sourceIssueId, redacted: true }
    : { redacted: true };
}

/**
 * Redacts restricted record metadata from record-related activity rows
 * (`record`, `record_database`, `record_column`, `record_view`) whenever the
 * requesting actor lacks `company_scope:read` or `"read"` permission on the
 * record's database. Preserves only `sourceIssueId` and `redacted: true`.
 */
export async function redactUnauthorizedRecordActivityRows<
  T extends {
    entityType: string;
    entityId: string;
    details: Record<string, unknown> | null;
  },
>(
  db: Db,
  actor: Request["actor"],
  companyId: string,
  rows: T[],
): Promise<T[]> {
  const recordRows = rows.filter((row) => RECORD_ACTIVITY_ENTITY_TYPES.has(row.entityType));
  if (recordRows.length === 0) return rows;

  const isRestrictedKeyScope =
    actor.type === "agent" &&
    Boolean(actor.keyScope) &&
    actor.keyScope?.kind !== "standard";

  let recordActor: RecordServiceActor | null = null;
  if (!isRestrictedKeyScope) {
    const [resolved, scopeDecision] = await Promise.all([
      resolveRecordServiceActorFromAuthorizationActor(db, actor, companyId),
      authorizationService(db).decide({
        actor: sanitizeAuthorizationActorForRecords(actor),
        action: "company_scope:read",
        resource: { type: "company", companyId },
      }),
    ]);
    if (isLowTrustRecordScopeAllowed(resolved, scopeDecision)) {
      recordActor = resolved;
    }
  }

  if (!recordActor) {
    return rows.map((row) =>
      RECORD_ACTIVITY_ENTITY_TYPES.has(row.entityType)
        ? { ...row, details: redactRecordActivityDetails(row.details) }
        : row,
    );
  }

  const redactQuarantined = isHigherTrustAgentForQuarantineRedaction(recordActor);
  const dbIdByRow = new Map<T, string>();
  const recordIdsToLookup = new Set<string>();
  for (const row of recordRows) {
    const rawDbId = row.details?.databaseId;
    if (typeof rawDbId === "string" && isUuid(rawDbId)) {
      dbIdByRow.set(row, rawDbId);
      if (redactQuarantined && row.entityType === "record" && isUuid(row.entityId)) {
        recordIdsToLookup.add(row.entityId);
      }
    } else if (row.entityType === "record_database" && isUuid(row.entityId)) {
      dbIdByRow.set(row, row.entityId);
    } else if (row.entityType === "record" && isUuid(row.entityId)) {
      recordIdsToLookup.add(row.entityId);
    }
  }

  const quarantinedRecordIds = new Set<string>();
  if (recordIdsToLookup.size > 0) {
    const lookedUp = await db
      .select({
        id: records.id,
        databaseId: records.databaseId,
        sourceTrust: records.sourceTrust,
      })
      .from(records)
      .where(
        and(
          eq(records.companyId, companyId),
          inArray(records.id, Array.from(recordIdsToLookup)),
        ),
      );
    const dbByRecordId = new Map(lookedUp.map((r) => [r.id, r.databaseId]));
    for (const r of lookedUp) {
      if (shouldRedactQuarantinedRecordForActor(r.sourceTrust, recordActor)) {
        quarantinedRecordIds.add(r.id);
      }
    }
    for (const row of recordRows) {
      if (!dbIdByRow.has(row)) {
        const foundDbId = dbByRecordId.get(row.entityId);
        if (foundDbId) dbIdByRow.set(row, foundDbId);
      }
    }
  }

  const databaseIds = Array.from(new Set(dbIdByRow.values()));
  const canReadByDbId = new Map<string, boolean>();
  if (databaseIds.length > 0) {
    const [dbRows, permRows] = await Promise.all([
      db
        .select()
        .from(recordDatabases)
        .where(
          and(
            eq(recordDatabases.companyId, companyId),
            inArray(recordDatabases.id, databaseIds),
          ),
        ),
      db
        .select()
        .from(recordDatabasePermissions)
        .where(
          and(
            eq(recordDatabasePermissions.companyId, companyId),
            inArray(recordDatabasePermissions.databaseId, databaseIds),
          ),
        ),
    ]);
    const permsByDbId = new Map<string, RecordDatabasePermissionRow[]>();
    for (const perm of permRows) {
      const list = permsByDbId.get(perm.databaseId);
      if (list) list.push(perm);
      else permsByDbId.set(perm.databaseId, [perm]);
    }
    for (const dbRow of dbRows) {
      const effective = evaluateEffectivePermissions(
        recordActor,
        dbRow,
        permsByDbId.get(dbRow.id) ?? [],
      );
      canReadByDbId.set(dbRow.id, effective.read);
    }
  }

  let changed = false;
  const result = rows.map((row) => {
    if (!RECORD_ACTIVITY_ENTITY_TYPES.has(row.entityType)) return row;
    const dbId = dbIdByRow.get(row);
    const isQuarantinedRecord =
      row.entityType === "record" && quarantinedRecordIds.has(row.entityId);
    if (dbId && canReadByDbId.get(dbId) === true && !isQuarantinedRecord) {
      return row;
    }
    changed = true;
    return { ...row, details: redactRecordActivityDetails(row.details) };
  });
  return changed ? result : rows;
}
