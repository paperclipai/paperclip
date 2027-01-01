import { randomUUID } from "node:crypto";
import type { Request } from "express";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  agents,
  companyMemberships,
  recordDatabaseNamespaces,
  recordDatabasePermissions,
  recordDatabases,
  teamMembers,
  teams,
  type Db,
  type RecordColumnRow,
  type RecordDatabasePermissionRow,
  type RecordDatabaseRow,
  type RecordViewRow,
} from "@paperclipai/db";
import {
  normalizeRecordDatabasePath,
  projectRecordViewFilters,
  projectRecordViewSorts,
  RECORD_OPTION_KEY_REGEX,
  slugifyRecordColumnKey,
  type CompanyRecordDetail,
  type CreateRecordSelectOptionInput,
  type PutRecordDatabasePermissionsInput,
  type RecordColumn,
  type RecordColumnConfig,
  type RecordColumnConfigInput,
  type RecordColumnKind,
  type RecordDatabase,
  type RecordDatabaseLowTrustWriteLockWarning,
  type RecordDatabasePermission,
  type RecordDatabasePermissionsResponse,
  type RecordDocumentSummary,
  type RecordPermissionAction,
  type RecordPropertyValidationIssue,
  type RecordSchemaColumnLike,
  type RecordSelectOption,
  type RecordStatusGroup,
  type RecordStatusOption,
  type RecordView,
} from "@paperclipai/shared";
import { badRequest, forbidden, notFound, unprocessable } from "../../errors.js";
import { authorizationService, type AuthorizationActor } from "../authorization.js";
import { getActorTeamIds, resolveActorResponsibleUserIds } from "../authorization-read-scope.js";
import { teamService } from "../teams.js";
import {
  areAgentsPositivelyLowTrust,
  hasStandardTrustAgentReaderOnDatabase,
  HUMAN_ONLY_RECORD_ROLES,
  recordPermissionRowGrantsStandardTrustExposure,
} from "../low-trust-privacy.js";
import {
  buildAgentRecordServiceActor,
  evaluateLowTrustRecordDatabasePermissions,
  evaluateResponsibleUserDatabasePermissions,
  intersectDatabasePermissions,
  isLowTrustRecordActor,
  isLowTrustRecordScopeAllowed,
} from "./trust-policy.js";
import {
  assertLowTrustCanPutPermissionsInTx,
  assertLowTrustTeamAccessAllowedInTx,
} from "./low-trust-db-policy.js";

export type DbOrTx = Db;

export interface RecordServiceActor {
  actorType: "user" | "agent";
  actorId: string;
  userId: string | null;
  agentId: string | null;
  runId?: string | null;
  isLocalImplicit?: boolean;
  isInstanceAdmin?: boolean;
  membershipRole?: string | null;
  agentRole?: string | null;
  actorTeamIds?: readonly string[];
  responsibleUserTeamIds?: readonly string[];
  responsibleUserTeamsByUserId?: Readonly<Record<string, readonly string[]>>;
  authActor?: AuthorizationActor;
  trustPreset?: "standard" | "low_trust_review";
  isPositivelyLowTrust?: boolean;
  canManageRecordDatabases?: boolean;
  unverifiedRun?: boolean;
  sourceIssueId?: string | null;
  trustDeniedDetail?: string | null;
}

const RECORD_RUN_ID_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function sanitizeAuthorizationActorForRecords(authActor: AuthorizationActor): AuthorizationActor {
  if (authActor.type === "agent" && authActor.runId && !RECORD_RUN_ID_UUID_RE.test(authActor.runId)) {
    return { ...authActor, runId: undefined };
  }
  return authActor;
}

export function toAuthorizationActorForRecords(
  actor: RecordServiceActor,
  companyId: string,
): AuthorizationActor {
  if (actor.authActor) return sanitizeAuthorizationActorForRecords(actor.authActor);
  if (actor.actorType === "agent") {
    return {
      type: "agent",
      companyId,
      agentId: actor.agentId ?? undefined,
      runId: actor.runId && RECORD_RUN_ID_UUID_RE.test(actor.runId) ? actor.runId : undefined,
    };
  }
  return {
    type: "board",
    userId: actor.userId ?? undefined,
    source: actor.isLocalImplicit ? "local_implicit" : "session",
    isInstanceAdmin: Boolean(actor.isInstanceAdmin),
    companyIds: [companyId],
    ...(actor.membershipRole
      ? {
          memberships: [
            {
              companyId,
              membershipRole: actor.membershipRole,
              status: "active",
            },
          ],
        }
      : {}),
  };
}

export function assertCanCreateRecordDatabase(actor: RecordServiceActor | undefined): void {
  if (isLowTrustRecordActor(actor)) {
    if (
      !actor?.canManageRecordDatabases ||
      actor.trustDeniedDetail ||
      actor.unverifiedRun
    ) {
      throw forbidden("Permission denied: low-trust agents cannot create record databases", {
        code: "record_database_permission_denied",
        action: "create",
      });
    }
  }
  if (
    actor?.actorType === "user" &&
    actor.membershipRole === "viewer" &&
    !actor.isInstanceAdmin &&
    !actor.isLocalImplicit
  ) {
    throw forbidden("Permission denied: company viewers cannot create record databases", {
      code: "record_database_permission_denied",
      action: "create",
    });
  }
}

export class RecordGenerationConflictError extends Error {
  readonly status = 409;
  readonly code = "record_generation_conflict" as const;
  readonly record: CompanyRecordDetail;

  constructor(record: CompanyRecordDetail) {
    super("record_generation_conflict");
    this.name = "RecordGenerationConflictError";
    this.record = record;
  }
}

export class RecordPropertiesValidationError extends Error {
  readonly status = 400;
  readonly code = "invalid_record_properties" as const;
  readonly errors: RecordPropertyValidationIssue[];

  constructor(errors: RecordPropertyValidationIssue[], message?: string) {
    super(
      message ??
        (errors.map((e) => `${e.path}: ${e.message}`).join("; ") || "Invalid record properties"),
    );
    this.name = "RecordPropertiesValidationError";
    this.errors = errors;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value.trim());
}

export function decodeRefParam(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.includes("%")) return trimmed;
  try {
    return decodeURIComponent(trimmed).trim();
  } catch {
    return trimmed;
  }
}

export function tryNormalizeDatabasePath(raw: string): string | null {
  try {
    return normalizeRecordDatabasePath(raw, { allowSubtreePrefix: false }).path;
  } catch {
    return null;
  }
}

export function slugifyOptionKey(input: string): string {
  const base = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^[-_]+|[-_]+$/g, "");
  const clean = base.length > 0 && /^[a-z0-9]/.test(base) ? base : `opt_${base || "item"}`;
  const sliced = clean.slice(0, 64).replace(/[-_]+$/g, "") || "option";
  return RECORD_OPTION_KEY_REGEX.test(sliced) ? sliced : "option";
}

function deduplicateOptionKey(baseKey: string, usedKeys: Set<string>): string {
  if (!usedKeys.has(baseKey)) {
    usedKeys.add(baseKey);
    return baseKey;
  }
  for (let i = 2; i < 10_000; i += 1) {
    const suffix = `_${i}`;
    const candidate = `${baseKey.slice(0, Math.max(1, 64 - suffix.length))}${suffix}`;
    if (!usedKeys.has(candidate)) {
      usedKeys.add(candidate);
      return candidate;
    }
  }
  throw unprocessable(`Could not generate unique option key for "${baseKey}"`);
}

function normalizeOptionsList(
  kind: "select" | "multi_select" | "status",
  rawOptions: readonly CreateRecordSelectOptionInput[] | undefined,
  existingOptions: ReadonlyArray<RecordSelectOption | RecordStatusOption> = [],
): Array<RecordSelectOption | RecordStatusOption> {
  if (!rawOptions) {
    return existingOptions.map((opt) => ({ ...opt }));
  }

  const existingById = new Map<string, RecordSelectOption | RecordStatusOption>();
  const existingByKey = new Map<string, RecordSelectOption | RecordStatusOption>();
  for (const existing of existingOptions) {
    existingById.set(existing.id, existing);
    existingByKey.set(existing.key.toLowerCase(), existing);
  }

  const usedIds = new Set<string>();
  const usedKeys = new Set<string>();
  const normalized: Array<RecordSelectOption | RecordStatusOption> = [];

  for (const raw of rawOptions) {
    const label = raw.label.trim();
    if (!label) {
      throw badRequest("Option label must not be empty");
    }

    let matchedExisting: RecordSelectOption | RecordStatusOption | undefined;
    if (raw.id && existingById.has(raw.id.trim())) {
      matchedExisting = existingById.get(raw.id.trim());
    } else if (!raw.id && raw.key && existingByKey.has(raw.key.trim().toLowerCase())) {
      const candidate = existingByKey.get(raw.key.trim().toLowerCase())!;
      if (!usedIds.has(candidate.id)) {
        matchedExisting = candidate;
      }
    }

    const id = raw.id?.trim() || matchedExisting?.id || `opt_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    if (usedIds.has(id)) {
      throw badRequest(`Duplicate option id "${id}" in column options`);
    }
    usedIds.add(id);

    const desiredKey = raw.key ? raw.key.trim().toLowerCase() : slugifyOptionKey(label);
    if (raw.key && usedKeys.has(desiredKey)) {
      throw badRequest(`Duplicate option key "${desiredKey}" in column options`);
    }
    const key = raw.key ? (usedKeys.add(desiredKey), desiredKey) : deduplicateOptionKey(desiredKey, usedKeys);

    const tone = raw.tone ?? matchedExisting?.tone;

    if (kind === "status") {
      const existingStatus = matchedExisting as RecordStatusOption | undefined;
      const group: RecordStatusGroup = raw.group ?? existingStatus?.group ?? "not_started";
      normalized.push({
        id,
        key,
        label,
        group,
        ...(tone ? { tone } : {}),
      });
    } else {
      normalized.push({
        id,
        key,
        label,
        ...(tone ? { tone } : {}),
      });
    }
  }

  return normalized;
}

export function normalizeColumnConfigInput(
  kind: RecordColumnKind,
  input: RecordColumnConfigInput | undefined,
  existingConfig?: RecordColumnConfig | null,
): RecordColumnConfig {
  const prev = existingConfig ?? {};

  switch (kind) {
    case "text": {
      const multiline = input?.multiline ?? prev.multiline;
      return multiline !== undefined ? { multiline } : {};
    }
    case "number": {
      const format = input?.format ?? prev.format;
      const currencyCode = input?.currencyCode ?? prev.currencyCode;
      const precision = input?.precision ?? prev.precision;
      return {
        ...(format !== undefined ? { format } : {}),
        ...(currencyCode !== undefined ? { currencyCode } : {}),
        ...(precision !== undefined ? { precision } : {}),
      };
    }
    case "boolean":
    case "url":
    case "email":
    case "json":
      return {};
    case "date": {
      const includeTime = input?.includeTime ?? prev.includeTime;
      return includeTime !== undefined ? { includeTime } : {};
    }
    case "user":
    case "agent": {
      const multiple = input?.multiple ?? prev.multiple;
      return multiple !== undefined ? { multiple } : {};
    }
    case "files": {
      const multiple = input?.multiple ?? prev.multiple;
      const accept = input?.accept ?? prev.accept;
      return {
        ...(multiple !== undefined ? { multiple } : {}),
        ...(accept !== undefined ? { accept } : {}),
      };
    }
    case "relation": {
      const cardinality = input?.cardinality ?? prev.cardinality ?? "many";
      return { cardinality };
    }
    case "select":
    case "multi_select": {
      const options = normalizeOptionsList(kind, input?.options, prev.options ?? []);
      return { options };
    }
    case "status": {
      const options = normalizeOptionsList("status", input?.options, prev.options ?? []);
      let defaultOptionId: string | null | undefined = prev.defaultOptionId;

      if (input?.defaultOptionId !== undefined) {
        defaultOptionId = input.defaultOptionId;
      } else if (input?.defaultOptionKey !== undefined) {
        if (input.defaultOptionKey === null) {
          defaultOptionId = null;
        } else {
          const match = options.find(
            (o) =>
              o.key.toLowerCase() === input.defaultOptionKey!.toLowerCase() ||
              o.id === input.defaultOptionKey,
          );
          if (!match) {
            throw badRequest(
              `defaultOptionKey "${input.defaultOptionKey}" does not match any status option`,
            );
          }
          defaultOptionId = match.id;
        }
      }

      if (defaultOptionId) {
        const resolved = options.find(
          (o) => o.id === defaultOptionId || o.key.toLowerCase() === defaultOptionId!.toLowerCase(),
        );
        if (!resolved) {
          if (input?.defaultOptionId !== undefined) {
            throw badRequest(`defaultOptionId "${defaultOptionId}" does not match any status option`);
          }
          defaultOptionId = options[0]?.id ?? null;
        } else {
          defaultOptionId = resolved.id;
        }
      } else if (defaultOptionId === undefined && options.length > 0) {
        defaultOptionId = null;
      }

      return {
        options,
        ...(defaultOptionId !== undefined ? { defaultOptionId } : {}),
      };
    }
  }
}

export function deriveUniqueColumnKey(
  desiredKey: string,
  existingKeys: ReadonlySet<string>,
): string {
  const base = slugifyRecordColumnKey(desiredKey);
  if (!existingKeys.has(base)) return base;
  for (let i = 2; i < 10_000; i += 1) {
    const suffix = `_${i}`;
    const candidate = `${base.slice(0, Math.max(1, 64 - suffix.length)).replace(/_+$/g, "")}${suffix}`;
    if (!existingKeys.has(candidate)) return candidate;
  }
  throw unprocessable(`Could not derive unique column key from "${desiredKey}"`);
}

export function deriveReverseRelationColumnMeta(params: {
  sourceDatabase: Pick<RecordDatabaseRow, "id" | "path" | "name">;
  targetDatabase: Pick<RecordDatabaseRow, "id" | "path" | "name">;
  forwardName: string;
  forwardKey: string;
  reverseColumnName?: string;
  reverseColumnKey?: string;
  existingTargetActiveKeys: ReadonlySet<string>;
}): { reverseName: string; reverseKey: string; explicitReverseKeyCollision: boolean } {
  const isSelfRelation = params.sourceDatabase.id === params.targetDatabase.id;
  const takenKeys = new Set(params.existingTargetActiveKeys);
  if (isSelfRelation) {
    takenKeys.add(params.forwardKey);
  }

  const leafSegment = params.sourceDatabase.path.split("/").pop() || params.sourceDatabase.name;
  const reverseName =
    params.reverseColumnName?.trim() ||
    (isSelfRelation ? `Related ${params.sourceDatabase.name} (${params.forwardName})` : params.sourceDatabase.name);

  if (params.reverseColumnKey) {
    const explicitKey = params.reverseColumnKey.trim().toLowerCase();
    if (takenKeys.has(explicitKey)) {
      return {
        reverseName,
        reverseKey: explicitKey,
        explicitReverseKeyCollision: true,
      };
    }
    return {
      reverseName,
      reverseKey: explicitKey,
      explicitReverseKeyCollision: false,
    };
  }

  const seed = params.reverseColumnName
    ? params.reverseColumnName
    : isSelfRelation
      ? `${params.forwardKey}_reverse`
      : leafSegment;
  const reverseKey = deriveUniqueColumnKey(seed, takenKeys);
  return {
    reverseName,
    reverseKey,
    explicitReverseKeyCollision: false,
  };
}

export function mapColumnRow(
  row: RecordColumnRow,
  meta?: {
    targetDbById?: ReadonlyMap<string, { path: string; name: string }>;
    columnKeyById?: ReadonlyMap<string, string>;
  },
): RecordColumn {
  const targetDb = row.relationTargetDatabaseId
    ? meta?.targetDbById?.get(row.relationTargetDatabaseId)
    : undefined;
  const pairedKey = row.pairedColumnId
    ? meta?.columnKeyById?.get(row.pairedColumnId)
    : undefined;

  return {
    id: row.id,
    companyId: row.companyId,
    databaseId: row.databaseId,
    key: row.key,
    name: row.name,
    description: row.description ?? null,
    kind: row.kind,
    config: row.config ?? {},
    required: row.required,
    position: row.position,
    relationTargetDatabaseId: row.relationTargetDatabaseId ?? null,
    ...(row.relationTargetDatabaseId
      ? {
          relationTargetDatabasePath: targetDb?.path ?? null,
          relationTargetDatabaseName: targetDb?.name ?? null,
        }
      : {}),
    pairedColumnId: row.pairedColumnId ?? null,
    ...(row.pairedColumnId ? { pairedColumnKey: pairedKey ?? null } : {}),
    isCanonicalEdgeOwner: row.isCanonicalEdgeOwner,
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function hasImageFilesColumn(
  columns: readonly Pick<RecordColumnRow, "kind" | "config" | "archivedAt">[],
): boolean {
  return columns.some(
    (col) =>
      col.archivedAt == null &&
      col.kind === "files" &&
      (col.config as RecordColumnConfig | null | undefined)?.accept === "images",
  );
}

export function resolveInitialRecordViewSettings(options: {
  layout: RecordView["layout"];
  columns: readonly Pick<RecordColumnRow, "kind" | "config" | "archivedAt">[];
  settings?: RecordView["settings"] | Record<string, unknown> | null;
}): Record<string, unknown> {
  const base: Record<string, unknown> = options.settings ? { ...options.settings } : {};
  if (
    options.layout === "board" &&
    base.cardPreview === undefined &&
    hasImageFilesColumn(options.columns)
  ) {
    base.cardPreview = "files";
  }
  return base;
}

export function mapViewRow(
  row: RecordViewRow,
  activeColumns?: readonly RecordSchemaColumnLike[],
): RecordView {
  const rawFilters = Array.isArray(row.filters) ? row.filters : [];
  const rawSorts = Array.isArray(row.sorts) ? row.sorts : [];
  return {
    id: row.id,
    companyId: row.companyId,
    databaseId: row.databaseId,
    name: row.name,
    layout: row.layout,
    groupByColumnId: row.groupByColumnId ?? null,
    filters: activeColumns ? projectRecordViewFilters(rawFilters, activeColumns) : rawFilters,
    sorts: activeColumns ? projectRecordViewSorts(rawSorts, activeColumns) : rawSorts,
    visibleColumnIds: row.visibleColumnIds ?? null,
    settings:
      row.settings && typeof row.settings === "object" && !Array.isArray(row.settings)
        ? (row.settings as RecordView["settings"])
        : {},
    position: row.position,
    isDefault: row.isDefault,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function mapPermissionRow(row: RecordDatabasePermissionRow): RecordDatabasePermission {
  return {
    id: row.id,
    companyId: row.companyId,
    databaseId: row.databaseId,
    principalType: row.principalType,
    principalId: row.principalId,
    canRead: row.canRead,
    canCreate: row.canCreate,
    canUpdate: row.canUpdate,
    canDelete: row.canDelete,
    canManageSchema: row.canManageSchema,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function mapDatabaseRow(
  row: RecordDatabaseRow,
  extras?: {
    columns?: RecordColumn[];
    views?: RecordView[];
    defaultViewId?: string | null;
    recordCount?: number;
    columnCount?: number;
    effectivePermissions?: Record<RecordPermissionAction, boolean>;
  },
): RecordDatabase {
  return {
    id: row.id,
    companyId: row.companyId,
    path: row.path,
    name: row.name,
    singularName: row.singularName ?? null,
    description: row.description ?? null,
    icon: row.icon ?? null,
    instructions: row.instructions ?? null,
    useTitleInNaturalKey: row.useTitleInNaturalKey,
    naturalKeyColumnIds: Array.isArray(row.naturalKeyColumnIds) ? row.naturalKeyColumnIds : [],
    accessMode: row.accessMode,
    ownerTeamId: row.ownerTeamId ?? null,
    schemaVersion: row.schemaVersion,
    createdByUserId: row.createdByUserId ?? null,
    createdByAgentId: row.createdByAgentId ?? null,
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(extras?.columns !== undefined ? { columns: extras.columns } : {}),
    ...(extras?.views !== undefined ? { views: extras.views } : {}),
    ...(extras?.defaultViewId !== undefined ? { defaultViewId: extras.defaultViewId } : {}),
    ...(extras?.recordCount !== undefined ? { recordCount: extras.recordCount } : {}),
    ...(extras?.columnCount !== undefined ? { columnCount: extras.columnCount } : {}),
    ...(extras?.effectivePermissions !== undefined
      ? { effectivePermissions: extras.effectivePermissions }
      : {}),
  };
}

export function mapDocumentSummary(docRow: {
  id: string;
  format: string;
  latestBody: string;
  latestRevisionId: string | null;
  latestRevisionNumber: number;
  updatedAt: Date;
  updatedByUserId: string | null;
  updatedByAgentId: string | null;
}): RecordDocumentSummary {
  return {
    documentId: docRow.id,
    format: docRow.format,
    body: docRow.latestBody,
    latestRevisionId: docRow.latestRevisionId ?? null,
    latestRevisionNumber: docRow.latestRevisionNumber,
    updatedAt: docRow.updatedAt.toISOString(),
    updatedByUserId: docRow.updatedByUserId ?? null,
    updatedByAgentId: docRow.updatedByAgentId ?? null,
  };
}

export async function resolveRecordServiceActorFromAuthorizationActor(
  db: DbOrTx,
  authActor: AuthorizationActor,
  companyId: string,
): Promise<RecordServiceActor> {
  if (authActor.type === "agent") {
    return buildAgentRecordServiceActor(db, authActor, companyId);
  }

  const isLocalImplicit = authActor.type === "board" && authActor.source === "local_implicit";
  const isInstanceAdmin = authActor.type === "board" && Boolean(authActor.isInstanceAdmin);
  const userId = authActor.type === "board" ? (authActor.userId ?? "board") : null;

  let membershipRole: string | null = null;
  if (authActor.type === "board") {
    const inlineMembership = authActor.memberships?.find(
      (item) => item.companyId === companyId && item.status === "active",
    );
    if (inlineMembership?.membershipRole) {
      membershipRole = inlineMembership.membershipRole;
    } else if (userId && !isLocalImplicit) {
      const [membership] = await db
        .select({ membershipRole: companyMemberships.membershipRole })
        .from(companyMemberships)
        .where(
          and(
            eq(companyMemberships.companyId, companyId),
            eq(companyMemberships.principalType, "user"),
            eq(companyMemberships.principalId, userId),
            eq(companyMemberships.status, "active"),
          ),
        )
        .limit(1);
      membershipRole = membership?.membershipRole ?? null;
    }
  }

  const actorTeamIds =
    userId && !isLocalImplicit
      ? await getActorTeamIds(db, companyId, "user", userId)
      : [];

  return {
    actorType: "user",
    actorId: userId ?? "board",
    userId,
    agentId: null,
    runId: authActor.type === "board" ? (authActor.runId ?? null) : null,
    isLocalImplicit,
    isInstanceAdmin,
    membershipRole,
    actorTeamIds,
    authActor,
  };
}

export async function resolveRecordServiceActor(
  db: DbOrTx,
  req: Request,
  companyId: string,
  options?: { allowLowTrustRecordBoundary?: boolean },
): Promise<RecordServiceActor> {
  if (
    req.actor.type === "agent" &&
    req.actor.keyScope &&
    req.actor.keyScope.kind !== "standard"
  ) {
    throw forbidden("Record databases are outside this actor's authorization boundary", {
      code: "record_scope_denied",
    });
  }
  const [resolved, scopeDecision] = await Promise.all([
    resolveRecordServiceActorFromAuthorizationActor(db, req.actor, companyId),
    authorizationService(db as Db).decide({
      actor: sanitizeAuthorizationActorForRecords(req.actor),
      action: "company_scope:read",
      resource: { type: "company", companyId },
    }),
  ]);
  if (!(options?.allowLowTrustRecordBoundary ? isLowTrustRecordScopeAllowed(resolved, scopeDecision) : scopeDecision.allowed)) {
    throw forbidden(
      scopeDecision.explanation || "Record databases are outside this actor's authorization boundary",
      {
        code: "record_scope_denied",
        reason: scopeDecision.reason,
      },
    );
  }
  return resolved;
}

export type EvaluableRecordDatabasePermission = Pick<
  RecordDatabasePermissionRow,
  "principalType" | "principalId" | "canRead" | "canCreate" | "canUpdate" | "canDelete" | "canManageSchema"
>;

function rowToFlags(row: EvaluableRecordDatabasePermission): Record<RecordPermissionAction, boolean> {
  return {
    read: row.canRead,
    create: row.canCreate,
    update: row.canUpdate,
    delete: row.canDelete,
    manage_schema: row.canManageSchema,
  };
}

function applyViewerReadOnlyCap(
  actor: RecordServiceActor | undefined,
  flags: Record<RecordPermissionAction, boolean>,
): Record<RecordPermissionAction, boolean> {
  if (
    actor?.actorType === "user" &&
    actor.membershipRole === "viewer" &&
    !actor.isInstanceAdmin &&
    !actor.isLocalImplicit
  ) {
    return {
      read: flags.read,
      create: false,
      update: false,
      delete: false,
      manage_schema: false,
    };
  }
  return flags;
}

const ALL_PERMS: Record<RecordPermissionAction, boolean> = {
  read: true,
  create: true,
  update: true,
  delete: true,
  manage_schema: true,
};
const NO_PERMS: Record<RecordPermissionAction, boolean> = {
  read: false,
  create: false,
  update: false,
  delete: false,
  manage_schema: false,
};

export function isOrphanedRestrictedDatabase(
  database: Pick<RecordDatabaseRow, "accessMode" | "createdByUserId"> & { ownerTeamId?: string | null },
  permissionRows: readonly EvaluableRecordDatabasePermission[],
): boolean {
  return (
    database.accessMode === "restricted" &&
    !database.createdByUserId &&
    !database.ownerTeamId &&
    !permissionRows.some((row) => row.canManageSchema)
  );
}

export function evaluateEffectivePermissions(
  actor: RecordServiceActor | undefined,
  database: Pick<RecordDatabaseRow, "accessMode" | "createdByUserId"> & { ownerTeamId?: string | null },
  permissionRows: readonly EvaluableRecordDatabasePermission[],
  options?: { hasStandardTrustReaders?: boolean },
): Record<RecordPermissionAction, boolean> {
  if (!actor) return { ...ALL_PERMS };
  if (actor.authActor?.type === "agent" && actor.authActor.keyScope && actor.authActor.keyScope.kind !== "standard") {
    return { ...NO_PERMS };
  }

  if (isLowTrustRecordActor(actor)) {
    return evaluateLowTrustRecordDatabasePermissions(actor, permissionRows, {
      accessMode: database.accessMode,
      createdByUserId: database.createdByUserId,
      ownerTeamId: database.ownerTeamId,
      hasStandardTrustReaders: options?.hasStandardTrustReaders,
    });
  }

  const isTeamOwnedRestricted = Boolean(database.ownerTeamId) && database.accessMode === "restricted";
  const isTeamScopedRestricted =
    database.accessMode === "restricted" &&
    (Boolean(database.ownerTeamId) || permissionRows.some((row) => row.principalType === "team"));
  const orphanedRestricted = isOrphanedRestrictedDatabase(database, permissionRows);
  const actorTeamIds = actor.actorTeamIds ?? [];
  const responsibleUserIds =
    actor.actorType === "agent" && actor.authActor?.type === "agent"
      ? [
          ...new Set(
            [actor.authActor.onBehalfOfUserId, actor.authActor.authorizingUserId].filter(
              (id): id is string => Boolean(id),
            ),
          ),
        ]
      : [];
  const responsibleUserTeamIds = actor.responsibleUserTeamIds ?? [];
  const finalize = (perms: Record<RecordPermissionAction, boolean>) => {
    let capped = applyViewerReadOnlyCap(actor, perms);
    if (
      orphanedRestricted &&
      actor.actorType === "user" &&
      actor.membershipRole === "owner" &&
      capped.read
    ) {
      capped = { ...capped, manage_schema: true };
    }
    if (!isTeamScopedRestricted || responsibleUserIds.length === 0) return capped;
    for (const uid of responsibleUserIds) {
      const uidTeams = actor.responsibleUserTeamsByUserId?.[uid] ?? responsibleUserTeamIds;
      const respPerms = evaluateResponsibleUserDatabasePermissions(
        uid,
        uidTeams,
        database,
        permissionRows,
      );
      capped = intersectDatabasePermissions(capped, respPerms);
    }
    return capped;
  };

  const isPrivilegedBoardOwner =
    actor.actorType === "user" &&
    (Boolean(actor.isLocalImplicit) ||
      (!isTeamOwnedRestricted &&
        Boolean(actor.userId && database.createdByUserId === actor.userId)));

  if (database.accessMode === "restricted" && isPrivilegedBoardOwner) {
    return finalize({ ...ALL_PERMS });
  }

  const directRow = permissionRows.find((row) => {
    if (actor.actorType === "user" && actor.userId) {
      return row.principalType === "user" && row.principalId === actor.userId;
    }
    if (actor.actorType === "agent" && actor.agentId) {
      return row.principalType === "agent" && row.principalId === actor.agentId;
    }
    return false;
  });

  if (directRow) {
    return finalize(rowToFlags(directRow));
  }

  if (database.ownerTeamId && actorTeamIds.includes(database.ownerTeamId)) {
    return finalize({ ...ALL_PERMS });
  }

  const teamRows =
    actorTeamIds.length > 0
      ? permissionRows.filter(
          (row) => row.principalType === "team" && actorTeamIds.includes(row.principalId),
        )
      : [];
  if (teamRows.length > 0) {
    return finalize({
      read: teamRows.some((r) => r.canRead),
      create: teamRows.some((r) => r.canCreate),
      update: teamRows.some((r) => r.canUpdate),
      delete: teamRows.some((r) => r.canDelete),
      manage_schema: teamRows.some((r) => r.canManageSchema),
    });
  }

  const candidateRoles = new Set<string>(["*"]);
  if (actor.actorType === "user") {
    candidateRoles.add("user");
    if (actor.membershipRole) {
      candidateRoles.add(actor.membershipRole.toLowerCase());
    }
  } else {
    candidateRoles.add("agent");
    if (actor.agentRole) {
      candidateRoles.add(actor.agentRole.toLowerCase());
    }
  }

  const roleRows = permissionRows.filter(
    (row) => row.principalType === "role" && candidateRoles.has(row.principalId.toLowerCase()),
  );

  if (roleRows.length > 0) {
    if (database.accessMode === "restricted") {
      if (isPrivilegedBoardOwner) {
        return {
          read: true,
          create: true,
          update: true,
          delete: true,
          manage_schema: true,
        };
      }
      return finalize({
        read: roleRows.some((r) => r.canRead),
        create: roleRows.some((r) => r.canCreate),
        update: roleRows.some((r) => r.canUpdate),
        delete: roleRows.some((r) => r.canDelete),
        manage_schema: roleRows.some((r) => r.canManageSchema),
      });
    }

    return applyViewerReadOnlyCap(actor, {
      read: roleRows.every((r) => r.canRead),
      create: roleRows.every((r) => r.canCreate),
      update: roleRows.every((r) => r.canUpdate),
      delete: roleRows.every((r) => r.canDelete),
      manage_schema: roleRows.every((r) => r.canManageSchema),
    });
  }

  if (database.accessMode === "company_open") {
    return applyViewerReadOnlyCap(actor, {
      read: true,
      create: true,
      update: true,
      delete: true,
      manage_schema: true,
    });
  }

  if (isPrivilegedBoardOwner) {
    return {
      read: true,
      create: true,
      update: true,
      delete: true,
      manage_schema: true,
    };
  }

  return {
    read: false,
    create: false,
    update: false,
    delete: false,
    manage_schema: false,
  };
}

export async function loadDatabasePermissionRows(tx: DbOrTx, companyId: string, databaseId: string): Promise<RecordDatabasePermissionRow[]> {
  return tx.select().from(recordDatabasePermissions)
    .where(and(eq(recordDatabasePermissions.companyId, companyId), eq(recordDatabasePermissions.databaseId, databaseId)))
    .orderBy(asc(recordDatabasePermissions.principalType), asc(recordDatabasePermissions.principalId));
}

export async function loadDatabasePermissionRowsByDatabaseIds(
  tx: DbOrTx,
  companyId: string,
  databaseIds: readonly string[],
): Promise<Map<string, RecordDatabasePermissionRow[]>> {
  const rowsByDatabaseId = new Map<string, RecordDatabasePermissionRow[]>();
  const uniqueIds = [...new Set(databaseIds)];
  if (uniqueIds.length === 0) return rowsByDatabaseId;
  for (const id of uniqueIds) rowsByDatabaseId.set(id, []);
  const rows = await tx.select().from(recordDatabasePermissions)
    .where(and(eq(recordDatabasePermissions.companyId, companyId), inArray(recordDatabasePermissions.databaseId, uniqueIds)))
    .orderBy(asc(recordDatabasePermissions.principalType), asc(recordDatabasePermissions.principalId));
  for (const row of rows) rowsByDatabaseId.get(row.databaseId)?.push(row);
  return rowsByDatabaseId;
}

const LOW_TRUST_WRITE_ACTIONS: ReadonlySet<RecordPermissionAction> = new Set([
  "create",
  "update",
  "delete",
  "manage_schema",
]);

export async function computeLowTrustWriteLockWarning(
  tx: DbOrTx,
  database: Pick<RecordDatabaseRow, "companyId" | "accessMode">,
  permissionRows: readonly EvaluableRecordDatabasePermission[],
): Promise<RecordDatabaseLowTrustWriteLockWarning> {
  const writerAgentIds = [
    ...new Set(
      permissionRows
        .filter(
          (row) =>
            row.principalType === "agent" &&
            (row.canCreate || row.canUpdate || row.canDelete || row.canManageSchema),
        )
        .map((row) => row.principalId),
    ),
  ];
  if (writerAgentIds.length === 0) {
    return {
      affectedLowTrustAgentIds: [],
      affectedLowTrustAgentNames: [],
      blockedByStandardTrustReaders: false,
    };
  }

  const lowTrustMap = await areAgentsPositivelyLowTrust(tx, database.companyId, writerAgentIds);
  const affectedLowTrustAgentIds = writerAgentIds.filter(
    (agentId) => lowTrustMap.get(agentId) === true,
  );
  if (affectedLowTrustAgentIds.length === 0) {
    return {
      affectedLowTrustAgentIds: [],
      affectedLowTrustAgentNames: [],
      blockedByStandardTrustReaders: false,
    };
  }

  const [agentRows, blockedByStandardTrustReaders] = await Promise.all([
    tx
      .select({ id: agents.id, name: agents.name })
      .from(agents)
      .where(
        and(
          eq(agents.companyId, database.companyId),
          inArray(agents.id, affectedLowTrustAgentIds),
        ),
      ),
    hasStandardTrustAgentReaderOnDatabase(tx, database.companyId, database, permissionRows),
  ]);
  const nameById = new Map(agentRows.map((row) => [row.id, row.name]));
  const affectedLowTrustAgentNames = affectedLowTrustAgentIds.map(
    (agentId) => nameById.get(agentId) ?? agentId,
  );

  return {
    affectedLowTrustAgentIds,
    affectedLowTrustAgentNames,
    blockedByStandardTrustReaders,
  };
}

export async function evaluateEffectivePermissionsForActor(
  tx: DbOrTx,
  actor: RecordServiceActor | undefined,
  database: Pick<RecordDatabaseRow, "companyId" | "accessMode" | "createdByUserId"> & { ownerTeamId?: string | null },
  permissionRows: readonly EvaluableRecordDatabasePermission[],
): Promise<Record<RecordPermissionAction, boolean>> {
  if (!isLowTrustRecordActor(actor)) {
    return evaluateEffectivePermissions(actor, database, permissionRows);
  }
  const hasStandardTrustReaders = await hasStandardTrustAgentReaderOnDatabase(
    tx,
    database.companyId,
    database,
    permissionRows,
  );
  return evaluateEffectivePermissions(actor, database, permissionRows, {
    hasStandardTrustReaders,
  });
}

export async function computeHasStandardTrustReadersByDatabaseId(
  tx: DbOrTx,
  companyId: string,
  databases: ReadonlyArray<Pick<RecordDatabaseRow, "id" | "accessMode"> & { ownerTeamId?: string | null }>,
  permsByDbId: ReadonlyMap<string, readonly EvaluableRecordDatabasePermission[]>,
): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>();
  const restrictedEntries: Array<{
    dbId: string;
    directAgentIds: string[];
    directlyDeniedAgentIds: Set<string>;
    readerTeamIds: string[];
  }> = [];
  const allReaderTeamIds = new Set<string>();

  for (const dbRow of databases) {
    if (dbRow.accessMode !== "restricted") {
      result.set(dbRow.id, true);
      continue;
    }
    const permRows = permsByDbId.get(dbRow.id) ?? [];
    const exposedRows = permRows.filter(recordPermissionRowGrantsStandardTrustExposure);
    const hasNonHumanRoleReader = exposedRows.some(
      (row) =>
        row.principalType === "role" &&
        !HUMAN_ONLY_RECORD_ROLES.has(row.principalId.toLowerCase()),
    );
    if (hasNonHumanRoleReader) {
      result.set(dbRow.id, true);
      continue;
    }
    const directAgentIds = exposedRows
      .filter((row) => row.principalType === "agent")
      .map((row) => row.principalId);
    const directlyDeniedAgentIds = new Set(
      permRows
        .filter(
          (row) =>
            row.principalType === "agent" && !recordPermissionRowGrantsStandardTrustExposure(row),
        )
        .map((row) => row.principalId),
    );
    const readerTeamIds = [
      ...new Set(
        [
          ...(dbRow.ownerTeamId ? [dbRow.ownerTeamId] : []),
          ...exposedRows
            .filter((row) => row.principalType === "team")
            .map((row) => row.principalId),
        ].filter((id) => isUuid(id)),
      ),
    ];
    if (directAgentIds.length === 0 && readerTeamIds.length === 0) {
      result.set(dbRow.id, false);
      continue;
    }
    for (const teamId of readerTeamIds) {
      allReaderTeamIds.add(teamId);
    }
    restrictedEntries.push({ dbId: dbRow.id, directAgentIds, directlyDeniedAgentIds, readerTeamIds });
  }

  const agentsByTeamId = new Map<string, string[]>();
  if (allReaderTeamIds.size > 0) {
    const teamIdArray = [...allReaderTeamIds];
    const teamAgentRows = await tx
      .select({ teamId: teamMembers.teamId, subjectId: teamMembers.subjectId })
      .from(teamMembers)
      .innerJoin(
        teams,
        and(
          eq(teams.id, teamMembers.teamId),
          eq(teams.companyId, teamMembers.companyId),
          isNull(teams.archivedAt),
        ),
      )
      .where(
        and(
          eq(teamMembers.companyId, companyId),
          eq(teamMembers.subjectType, "agent"),
          sql`${teamMembers.teamId} = any(${sql.param(teamIdArray)}::uuid[])`,
        ),
      );
    for (const row of teamAgentRows) {
      const list = agentsByTeamId.get(row.teamId) ?? [];
      list.push(row.subjectId);
      agentsByTeamId.set(row.teamId, list);
    }
  }

  const allReaderAgentIds = new Set<string>();
  const resolvedEntries: Array<{ dbId: string; readerAgentIds: string[] }> = [];
  for (const entry of restrictedEntries) {
    const agentSet = new Set<string>(entry.directAgentIds);
    for (const teamId of entry.readerTeamIds) {
      for (const agentId of agentsByTeamId.get(teamId) ?? []) {
        if (!entry.directlyDeniedAgentIds.has(agentId)) {
          agentSet.add(agentId);
        }
      }
    }
    if (agentSet.size === 0) {
      result.set(entry.dbId, false);
      continue;
    }
    const readerAgentIds = [...agentSet];
    for (const agentId of readerAgentIds) {
      allReaderAgentIds.add(agentId);
    }
    resolvedEntries.push({ dbId: entry.dbId, readerAgentIds });
  }

  if (resolvedEntries.length > 0) {
    const lowTrustMap = await areAgentsPositivelyLowTrust(tx, companyId, [...allReaderAgentIds]);
    for (const entry of resolvedEntries) {
      result.set(
        entry.dbId,
        entry.readerAgentIds.some((agentId) => !lowTrustMap.get(agentId)),
      );
    }
  }

  return result;
}

export async function assertDatabasePermission(
  tx: DbOrTx,
  database: RecordDatabaseRow,
  actor: RecordServiceActor | undefined,
  action: RecordPermissionAction,
  preloadedRows?: readonly RecordDatabasePermissionRow[],
): Promise<Record<RecordPermissionAction, boolean>> {
  if (isLowTrustRecordActor(actor)) {
    let effectiveDatabase = database;
    let rows: readonly RecordDatabasePermissionRow[];
    if (LOW_TRUST_WRITE_ACTIONS.has(action)) {
      const [lockedDb] = await tx
        .select()
        .from(recordDatabases)
        .where(
          and(
            eq(recordDatabases.companyId, database.companyId),
            eq(recordDatabases.id, database.id),
          ),
        )
        .for("share")
        .limit(1);
      if (lockedDb) {
        effectiveDatabase = lockedDb;
      }
      rows = await loadDatabasePermissionRows(
        tx,
        effectiveDatabase.companyId,
        effectiveDatabase.id,
      );
    } else {
      rows =
        preloadedRows ?? (await loadDatabasePermissionRows(tx, database.companyId, database.id));
    }

    const directEffective = evaluateLowTrustRecordDatabasePermissions(actor!, rows, {
      accessMode: "restricted",
      createdByUserId: effectiveDatabase.createdByUserId,
      ownerTeamId: effectiveDatabase.ownerTeamId,
      hasStandardTrustReaders: false,
    });
    const hasStandardTrustReaders = await hasStandardTrustAgentReaderOnDatabase(
      tx,
      effectiveDatabase.companyId,
      effectiveDatabase,
      rows,
    );
    const effective = evaluateLowTrustRecordDatabasePermissions(actor!, rows, {
      accessMode: effectiveDatabase.accessMode,
      createdByUserId: effectiveDatabase.createdByUserId,
      ownerTeamId: effectiveDatabase.ownerTeamId,
      hasStandardTrustReaders,
    });
    if (!effective[action]) {
      if (
        LOW_TRUST_WRITE_ACTIONS.has(action) &&
        directEffective[action] &&
        (effectiveDatabase.accessMode !== "restricted" || hasStandardTrustReaders)
      ) {
        throw forbidden(
          `Low-trust agents cannot "${action}" in record database "${effectiveDatabase.path}" while it is open or readable by standard-trust agents`,
          {
            code: "low_trust_mixed_trust_db_write_blocked",
            databaseId: effectiveDatabase.id,
            databasePath: effectiveDatabase.path,
            action,
          },
        );
      }
      throw forbidden(
        `Permission denied: missing "${action}" permission on record database "${effectiveDatabase.path}"`,
        {
          code: "record_database_permission_denied",
          databaseId: effectiveDatabase.id,
          databasePath: effectiveDatabase.path,
          action,
        },
      );
    }
    return effective;
  }

  const rows =
    preloadedRows ?? (await loadDatabasePermissionRows(tx, database.companyId, database.id));
  const effective = evaluateEffectivePermissions(actor, database, rows);
  if (!effective[action]) {
    if (database.ownerTeamId && database.accessMode === "restricted" && !effective.read) {
      throw notFound(`Record database "${database.path}" not found`);
    }
    throw forbidden(
      `Permission denied: missing "${action}" permission on record database "${database.path}"`,
      {
        code: "record_database_permission_denied",
        databaseId: database.id,
        databasePath: database.path,
        action,
      },
    );
  }
  return effective;
}

export async function getPermissionsForDatabase(
  db: Db,
  database: RecordDatabaseRow,
  actor?: RecordServiceActor,
): Promise<RecordDatabasePermissionsResponse> {
  const segments = database.path.split("/").filter(Boolean);
  const ancestorPrefixes: string[] = [];
  for (let i = segments.length - 1; i >= 1; i -= 1) {
    ancestorPrefixes.push(segments.slice(0, i).join("/"));
  }

  const [rows, ancestorNamespaces] = await Promise.all([
    loadDatabasePermissionRows(db, database.companyId, database.id),
    ancestorPrefixes.length > 0
      ? db
          .select({
            path: recordDatabaseNamespaces.path,
            accessMode: recordDatabaseNamespaces.accessMode,
          })
          .from(recordDatabaseNamespaces)
          .where(
            and(
              eq(recordDatabaseNamespaces.companyId, database.companyId),
              inArray(recordDatabaseNamespaces.path, ancestorPrefixes),
            ),
          )
      : Promise.resolve<Array<{ path: string; accessMode: RecordDatabaseRow["accessMode"] }>>([]),
  ]);
  const effective = await assertDatabasePermission(db, database, actor, "read", rows);
  const lowTrustWriteLockWarning = await computeLowTrustWriteLockWarning(db, database, rows);

  let nearestParent: { path: string; accessMode: RecordDatabaseRow["accessMode"] } | null = null;
  if (ancestorNamespaces.length > 0) {
    const byPath = new Map(ancestorNamespaces.map((ns) => [ns.path, ns]));
    for (const prefix of ancestorPrefixes) {
      const found = byPath.get(prefix);
      if (found) {
        nearestParent = found;
        break;
      }
    }
  }

  return {
    databaseId: database.id,
    accessMode: database.accessMode,
    permissions: rows.map(mapPermissionRow),
    effectivePermissions: effective,
    lowTrustWriteLockWarning,
    parentNamespaceAccessMode: nearestParent?.accessMode ?? null,
    parentNamespacePath: nearestParent?.path ?? null,
  };
}

export async function putPermissionsForDatabase(
  db: Db,
  database: RecordDatabaseRow,
  input: PutRecordDatabasePermissionsInput,
  actor?: RecordServiceActor,
): Promise<RecordDatabasePermissionsResponse> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    // Always serialize permission mutations against concurrent low-trust writes
    // (which acquire FOR SHARE on record_databases in assertDatabasePermission).
    const [lockedDatabase] = await tx
      .select()
      .from(recordDatabases)
      .where(
        and(
          eq(recordDatabases.companyId, database.companyId),
          eq(recordDatabases.id, database.id),
        ),
      )
      .for("update")
      .limit(1);
    if (!lockedDatabase) {
      throw notFound("Record database not found");
    }

    const existingPermRows = await loadDatabasePermissionRows(
      tx,
      lockedDatabase.companyId,
      lockedDatabase.id,
    );
    const wasOrphanedRestricted = isOrphanedRestrictedDatabase(lockedDatabase, existingPermRows);
    await assertDatabasePermission(tx, lockedDatabase, actor, "manage_schema", existingPermRows);

    const seenPrincipals = new Set<string>();
    const teamGrantIds: string[] = [];
    for (const grant of input.permissions) {
      const principalId = grant.principalId.trim();
      const key = `${grant.principalType}:${principalId}`;
      if (seenPrincipals.has(key)) {
        throw badRequest(
          `Duplicate permission grant for ${grant.principalType} "${grant.principalId}"`,
        );
      }
      seenPrincipals.add(key);
      if (grant.principalType === "team") {
        teamGrantIds.push(principalId);
      }
    }
    if (teamGrantIds.length > 0) {
      const activeTeams = await tx
        .select({ id: teams.id })
        .from(teams)
        .where(
          and(
            eq(teams.companyId, database.companyId),
            inArray(teams.id, teamGrantIds),
            isNull(teams.archivedAt),
          ),
        );
      const activeTeamIdSet = new Set(activeTeams.map((row) => row.id));
      for (const teamId of teamGrantIds) {
        if (!activeTeamIdSet.has(teamId)) {
          throw unprocessable(`Active team "${teamId}" not found in this company`);
        }
      }
      if (actor) {
        if (isLowTrustRecordActor(actor)) {
          await assertLowTrustTeamAccessAllowedInTx(tx, {
            companyId: database.companyId,
            actor,
            teamIds: teamGrantIds,
            action: "manage_schema",
            database: { id: lockedDatabase.id, path: lockedDatabase.path },
          });
        } else {
          await teamService(tx as unknown as Db).assertTeamGrantsAllowed({
            companyId: database.companyId,
            teamIds: teamGrantIds,
            actor: toAuthorizationActorForRecords(actor, database.companyId),
            target: { resourceType: "record_database", resourceId: database.id },
          });
        }
      }
    }

    const now = new Date();
    const prevAccessMode = lockedDatabase.accessMode;
    let nextAccessMode = lockedDatabase.accessMode;
    if (input.accessMode && input.accessMode !== lockedDatabase.accessMode) {
      nextAccessMode = input.accessMode;
    }

    if (isLowTrustRecordActor(actor)) {
      const candidatePermissionRows: EvaluableRecordDatabasePermission[] = input.permissions.map(
        (grant) => ({
          principalType: grant.principalType,
          principalId: grant.principalId.trim(),
          canRead: grant.canRead ?? true,
          canCreate: grant.canCreate ?? true,
          canUpdate: grant.canUpdate ?? true,
          canDelete: grant.canDelete ?? true,
          canManageSchema: grant.canManageSchema ?? false,
        }),
      );
      await assertLowTrustCanPutPermissionsInTx(tx, {
        companyId: lockedDatabase.companyId,
        actor,
        database: lockedDatabase,
        nextAccessMode,
        candidatePermissionRows,
      });
    }

    if (nextAccessMode !== lockedDatabase.accessMode) {
      await tx
        .update(recordDatabases)
        .set({ accessMode: nextAccessMode, updatedAt: now })
        .where(eq(recordDatabases.id, lockedDatabase.id));
    }

    await tx
      .delete(recordDatabasePermissions)
      .where(
        and(
          eq(recordDatabasePermissions.companyId, lockedDatabase.companyId),
          eq(recordDatabasePermissions.databaseId, lockedDatabase.id),
        ),
      );

    const grantsToInsert = [...input.permissions];
    if (
      prevAccessMode !== "restricted" &&
      nextAccessMode === "restricted" &&
      actor?.actorType === "user" &&
      actor.userId &&
      !actor.isLocalImplicit &&
      !seenPrincipals.has(`user:${actor.userId}`)
    ) {
      const candidateRows: EvaluableRecordDatabasePermission[] = grantsToInsert.map((grant) => ({
        principalType: grant.principalType,
        principalId: grant.principalId.trim(),
        canRead: grant.canRead ?? true,
        canCreate: grant.canCreate ?? true,
        canUpdate: grant.canUpdate ?? true,
        canDelete: grant.canDelete ?? true,
        canManageSchema: grant.canManageSchema ?? false,
      }));
      const wouldLockOutSelf = !evaluateEffectivePermissions(
        actor,
        { ...lockedDatabase, accessMode: nextAccessMode },
        candidateRows,
      ).manage_schema;
      if (wouldLockOutSelf) {
        seenPrincipals.add(`user:${actor.userId}`);
        grantsToInsert.push({
          principalType: "user",
          principalId: actor.userId,
          canRead: true,
          canCreate: true,
          canUpdate: true,
          canDelete: true,
          canManageSchema: true,
        });
      }
    }
    if (
      nextAccessMode === "restricted" &&
      actor?.actorType === "agent" &&
      actor.agentId
    ) {
      if (!seenPrincipals.has(`agent:${actor.agentId}`)) {
        seenPrincipals.add(`agent:${actor.agentId}`);
        grantsToInsert.push({
          principalType: "agent",
          principalId: actor.agentId,
          canRead: true,
          canCreate: true,
          canUpdate: true,
          canDelete: true,
          canManageSchema: true,
        });
      }
      const responsibleUserIds = resolveActorResponsibleUserIds(
        toAuthorizationActorForRecords(actor, lockedDatabase.companyId),
      );
      if (responsibleUserIds.length > 0) {
        const manageTeamIds = grantsToInsert
          .filter((grant) => grant.principalType === "team" && grant.canManageSchema === true)
          .map((grant) => grant.principalId.trim());
        const coveredUsers = new Set<string>();
        if (manageTeamIds.length > 0) {
          const teamMemberRows = await tx
            .select({ subjectId: teamMembers.subjectId })
            .from(teamMembers)
            .where(
              and(
                eq(teamMembers.companyId, lockedDatabase.companyId),
                inArray(teamMembers.teamId, manageTeamIds),
                eq(teamMembers.subjectType, "user"),
                inArray(teamMembers.subjectId, responsibleUserIds),
              ),
            );
          for (const row of teamMemberRows) coveredUsers.add(row.subjectId);
        }
        for (const userId of responsibleUserIds) {
          if (
            userId === lockedDatabase.createdByUserId ||
            seenPrincipals.has(`user:${userId}`) ||
            coveredUsers.has(userId)
          ) {
            continue;
          }
          seenPrincipals.add(`user:${userId}`);
          grantsToInsert.push({
            principalType: "user",
            principalId: userId,
            canRead: true,
            canCreate: true,
            canUpdate: true,
            canDelete: true,
            canManageSchema: true,
          });
        }
      }
    }

    if (
      nextAccessMode === "restricted" &&
      !lockedDatabase.createdByUserId &&
      !lockedDatabase.ownerTeamId &&
      !grantsToInsert.some((grant) => grant.canManageSchema === true)
    ) {
      if (
        wasOrphanedRestricted &&
        actor?.actorType === "user" &&
        actor.userId &&
        !actor.isLocalImplicit
      ) {
        const existingActorGrantIdx = grantsToInsert.findIndex(
          (grant) => grant.principalType === "user" && grant.principalId.trim() === actor.userId,
        );
        if (existingActorGrantIdx >= 0) {
          grantsToInsert[existingActorGrantIdx] = {
            ...grantsToInsert[existingActorGrantIdx]!,
            canRead: true,
            canCreate: true,
            canUpdate: true,
            canDelete: true,
            canManageSchema: true,
          };
        } else {
          seenPrincipals.add(`user:${actor.userId}`);
          grantsToInsert.push({
            principalType: "user",
            principalId: actor.userId,
            canRead: true,
            canCreate: true,
            canUpdate: true,
            canDelete: true,
            canManageSchema: true,
          });
        }
      } else {
        throw badRequest(
          "A private database without a human owner must retain at least one principal with manage access.",
          { code: "record_database_missing_manager" },
        );
      }
    }

    let insertedRows: RecordDatabasePermissionRow[] = [];
    if (grantsToInsert.length > 0) {
      insertedRows = await tx
        .insert(recordDatabasePermissions)
        .values(
          grantsToInsert.map((grant) => ({
            companyId: lockedDatabase.companyId,
            databaseId: lockedDatabase.id,
            principalType: grant.principalType,
            principalId: grant.principalId.trim(),
            canRead: grant.canRead ?? true,
            canCreate: grant.canCreate ?? true,
            canUpdate: grant.canUpdate ?? true,
            canDelete: grant.canDelete ?? true,
            canManageSchema: grant.canManageSchema ?? false,
            createdAt: now,
            updatedAt: now,
          })),
        )
        .returning();
    }

    const updatedDb: RecordDatabaseRow = {
      ...lockedDatabase,
      accessMode: nextAccessMode,
      updatedAt: now,
    };
    const [effective, lowTrustWriteLockWarning] = await Promise.all([
      evaluateEffectivePermissionsForActor(tx, actor, updatedDb, insertedRows),
      computeLowTrustWriteLockWarning(tx, updatedDb, insertedRows),
    ]);

    return {
      databaseId: lockedDatabase.id,
      accessMode: nextAccessMode,
      permissions: insertedRows.map(mapPermissionRow),
      effectivePermissions: effective,
      lowTrustWriteLockWarning,
    };
  });
}
