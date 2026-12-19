import { and, asc, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import {
  agents,
  companyMemberships,
  recordColumns,
  recordDatabases,
  recordRelations,
  records,
  type CompanyRecordRow,
  type RecordColumnRow,
  type RecordDatabaseRow,
} from "@paperclipai/db";
import type {
  CompanyRecordDetail,
  ModifyRecordRelationsInput,
  RecordRelationInputOperation,
} from "@paperclipai/shared";
import { badRequest } from "../../errors.js";
import {
  assertDatabasePermission,
  decodeRefParam,
  evaluateEffectivePermissions,
  isUuid,
  loadDatabasePermissionRows,
  loadDatabasePermissionRowsByDatabaseIds,
  RecordGenerationConflictError,
  RecordPropertiesValidationError,
  type DbOrTx,
  type RecordServiceActor,
} from "./common.js";
import {
  isLowTrustRecordActor,
  resolveRecordWriteSourceTrust,
  shouldRedactQuarantinedRecordForActor,
} from "./trust-policy.js";
import {
  hydrateCompanyRecordDetailInTx,
  loadActiveColumnsForDatabase,
} from "./records-hydrate.js";
import { reconcileDependentsForEntityInTx } from "../coordination/evaluation.js";
import { loadOneHopRelationsInTx, onRecordPatchedInTx } from "../coordination/index.js";
import {
  appendRecordChangeInTx,
  extractRelationTargetIdsByColId,
} from "./records-history.js";

export async function validateCompanyPrincipalsInValues(params: {
  tx: DbOrTx;
  companyId: string;
  activeColumns: readonly RecordColumnRow[];
  values: Readonly<Record<string, unknown>>;
  actor?: RecordServiceActor;
}): Promise<void> {
  const { tx, companyId, activeColumns, values, actor } = params;

  const userRefs: Array<{ col: RecordColumnRow; userId: string; path: string }> = [];
  const agentRefs: Array<{ col: RecordColumnRow; agentId: string; path: string }> = [];

  for (const col of activeColumns) {
    if (col.kind !== "user" && col.kind !== "agent") continue;
    const raw = values[col.id];
    if (raw === null || raw === undefined) continue;

    if (Array.isArray(raw)) {
      raw.forEach((item, idx) => {
        if (typeof item === "string" && item.trim().length > 0) {
          if (col.kind === "user") {
            userRefs.push({ col, userId: item.trim(), path: `properties.${col.key}[${idx}]` });
          } else {
            agentRefs.push({ col, agentId: item.trim(), path: `properties.${col.key}[${idx}]` });
          }
        }
      });
    } else if (typeof raw === "string" && raw.trim().length > 0) {
      if (col.kind === "user") {
        userRefs.push({ col, userId: raw.trim(), path: `properties.${col.key}` });
      } else {
        agentRefs.push({ col, agentId: raw.trim(), path: `properties.${col.key}` });
      }
    }
  }

  const issuesList: ConstructorParameters<typeof RecordPropertiesValidationError>[0] = [];

  if (agentRefs.length > 0) {
    const uuidAgentIds = [
      ...new Set(agentRefs.map((r) => r.agentId).filter((id) => isUuid(id))),
    ];
    const validAgentIds = new Set<string>();
    if (uuidAgentIds.length > 0) {
      const found = await tx
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.companyId, companyId), inArray(agents.id, uuidAgentIds)));
      for (const row of found) {
        validAgentIds.add(row.id);
      }
    }

    for (const ref of agentRefs) {
      if (!isUuid(ref.agentId) || !validAgentIds.has(ref.agentId)) {
        issuesList.push({
          path: ref.path,
          columnKey: ref.col.key,
          columnId: ref.col.id,
          code: "invalid_type",
          message: `Agent "${ref.agentId}" does not belong to this company`,
        });
      }
    }
  }

  if (userRefs.length > 0) {
    const uniqueUserIds = [...new Set(userRefs.map((r) => r.userId))];
    const validUserIds = new Set<string>();
    if (actor?.isLocalImplicit && actor.userId) {
      validUserIds.add(actor.userId);
    }

    const foundMembers = await tx
      .select({ principalId: companyMemberships.principalId })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.status, "active"),
          inArray(companyMemberships.principalId, uniqueUserIds),
        ),
      );
    for (const row of foundMembers) {
      validUserIds.add(row.principalId);
    }

    for (const ref of userRefs) {
      if (!validUserIds.has(ref.userId)) {
        issuesList.push({
          path: ref.path,
          columnKey: ref.col.key,
          columnId: ref.col.id,
          code: "invalid_type",
          message: `User "${ref.userId}" is not an active member of this company`,
        });
      }
    }
  }

  if (issuesList.length > 0) {
    throw new RecordPropertiesValidationError(issuesList);
  }
}

export async function resolveTargetRecordIdsInTx(params: {
  tx: DbOrTx;
  companyId: string;
  targetDatabaseId: string;
  rawTargets: readonly string[];
  col: Pick<RecordColumnRow, "id" | "key" | "name">;
  fieldPath?: string;
  actor?: RecordServiceActor;
}): Promise<string[]> {
  const { tx, companyId, targetDatabaseId, rawTargets, col, actor } = params;
  if (rawTargets.length === 0) return [];
  const basePath = params.fieldPath ?? `properties.${col.key}`;

  const trimmedTargets = rawTargets.map((t) => t.trim());
  const uuidRefs = [...new Set(trimmedTargets.filter((t) => isUuid(t)).map((t) => t.toLowerCase()))];
  const nonEmptyRefs = [...new Set(trimmedTargets.filter((t) => t.length > 0))];
  const lowerRefs = [...new Set(nonEmptyRefs.map((t) => t.toLowerCase()))];

  const matchOr: SQL[] = [];
  if (uuidRefs.length > 0) {
    matchOr.push(inArray(records.id, uuidRefs));
  }
  if (nonEmptyRefs.length > 0) {
    matchOr.push(inArray(records.recordKey, nonEmptyRefs));
    matchOr.push(
      sql`lower(btrim(${records.title})) IN (${sql.join(
        lowerRefs.map((v) => sql`${v}::text`),
        sql`, `,
      )})`,
    );
  }

  const candidates =
    matchOr.length === 0
      ? []
      : await tx
          .select({
            id: records.id,
            recordKey: records.recordKey,
            title: records.title,
            sourceTrust: records.sourceTrust,
          })
          .from(records)
          .where(
            and(
              eq(records.companyId, companyId),
              eq(records.databaseId, targetDatabaseId),
              isNull(records.archivedAt),
              or(...matchOr),
            ),
          );

  const byId = new Map<string, string>();
  const byRecordKey = new Map<string, string>();
  const byExactTitle = new Map<string, string[]>();
  const byLowerTitle = new Map<string, string[]>();

  for (const row of candidates) {
    byId.set(row.id.toLowerCase(), row.id);
    if (shouldRedactQuarantinedRecordForActor(row.sourceTrust, actor)) {
      continue;
    }
    if (row.recordKey) {
      byRecordKey.set(row.recordKey, row.id);
    }
    const exactList = byExactTitle.get(row.title) ?? [];
    exactList.push(row.id);
    byExactTitle.set(row.title, exactList);

    const lower = row.title.trim().toLowerCase();
    const lowerList = byLowerTitle.get(lower) ?? [];
    lowerList.push(row.id);
    byLowerTitle.set(lower, lowerList);
  }

  const resolvedIds: string[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < rawTargets.length; i += 1) {
    const raw = rawTargets[i]!.trim();
    let matchedId: string | undefined;

    if (isUuid(raw) && byId.has(raw.toLowerCase())) {
      matchedId = byId.get(raw.toLowerCase());
    } else if (byRecordKey.has(raw)) {
      matchedId = byRecordKey.get(raw);
    } else {
      const exactMatches = byExactTitle.get(raw) ?? [];
      if (exactMatches.length === 1) {
        matchedId = exactMatches[0];
      } else if (exactMatches.length > 1) {
        throw new RecordPropertiesValidationError([
          {
            path: `${basePath}[${i}]`,
            columnKey: col.key,
            columnId: col.id,
            code: "invalid_type",
            message: `Relation target title "${raw}" matches multiple records in target database; specify record ID or recordKey`,
          },
        ]);
      } else {
        const lowerMatches = byLowerTitle.get(raw.toLowerCase()) ?? [];
        if (lowerMatches.length === 1) {
          matchedId = lowerMatches[0];
        } else if (lowerMatches.length > 1) {
          throw new RecordPropertiesValidationError([
            {
              path: `${basePath}[${i}]`,
              columnKey: col.key,
              columnId: col.id,
              code: "invalid_type",
              message: `Relation target title "${raw}" matches multiple records in target database; specify record ID or recordKey`,
            },
          ]);
        }
      }
    }

    if (!matchedId) {
      throw new RecordPropertiesValidationError([
        {
          path: `${basePath}[${i}]`,
          columnKey: col.key,
          columnId: col.id,
          code: "invalid_type",
          message: `Related target record "${raw}" was not found in target database`,
        },
      ]);
    }

    if (!seen.has(matchedId)) {
      seen.add(matchedId);
      resolvedIds.push(matchedId);
    }
  }

  return resolvedIds;
}

type CrossDbRelationAccessMode = "none" | "assert_read" | "evaluate_read";

function classifyCrossDbRelationAccess(
  col: RecordColumnRow | undefined,
  op: RecordRelationInputOperation,
  actor: RecordServiceActor | undefined,
): CrossDbRelationAccessMode {
  if (!actor || !col || col.kind !== "relation" || !col.relationTargetDatabaseId) {
    return "none";
  }
  if (col.relationTargetDatabaseId === col.databaseId) {
    return "none";
  }
  if (isLowTrustRecordActor(actor)) {
    return "assert_read";
  }
  const hasOutgoingTargetLookup =
    (op.mode === "replace" && op.targets.length > 0) ||
    (op.mode === "patch" && op.add.length > 0);
  const hasNonUuidRemovalLookup =
    op.mode === "patch" && op.remove.some((r) => !isUuid(r.trim()));
  if (hasOutgoingTargetLookup || hasNonUuidRemovalLookup) {
    return "assert_read";
  }
  if (op.mode === "patch" && op.remove.length > 0) {
    return "evaluate_read";
  }
  return "none";
}

export async function applyRelationOperationsInTx(params: {
  tx: DbOrTx;
  companyId: string;
  sourceRecordId: string;
  activeColumns: readonly RecordColumnRow[];
  relations: Readonly<Record<string, RecordRelationInputOperation>>;
  actor?: RecordServiceActor;
}): Promise<void> {
  const { tx, companyId, sourceRecordId, activeColumns, relations, actor } = params;
  const entries = Object.entries(relations);
  if (entries.length === 0) return;

  const colById = new Map(activeColumns.map((c) => [c.id, c]));
  const entryAccessModes = entries.map(([columnId, op]) =>
    classifyCrossDbRelationAccess(colById.get(columnId), op, actor),
  );
  const crossDbTargetIds = [
    ...new Set(
      entries.flatMap(([columnId], idx) => {
        if (entryAccessModes[idx] === "none") return [];
        const targetDbId = colById.get(columnId)?.relationTargetDatabaseId;
        return targetDbId ? [targetDbId] : [];
      }),
    ),
  ];

  const targetDbById = new Map<string, RecordDatabaseRow>();
  let targetPermRowsByDbId = new Map<string, Awaited<ReturnType<typeof loadDatabasePermissionRows>>>();
  if (crossDbTargetIds.length > 0) {
    const [targetDbRows, loadedPermRowsByDbId] = await Promise.all([
      tx
        .select()
        .from(recordDatabases)
        .where(
          and(
            eq(recordDatabases.companyId, companyId),
            inArray(recordDatabases.id, crossDbTargetIds),
          ),
        ),
      loadDatabasePermissionRowsByDatabaseIds(tx, companyId, crossDbTargetIds),
    ]);
    for (const row of targetDbRows) {
      targetDbById.set(row.id, row);
    }
    targetPermRowsByDbId = loadedPermRowsByDbId;
  }

  for (let entryIdx = 0; entryIdx < entries.length; entryIdx += 1) {
    const [columnId, op] = entries[entryIdx]!;
    const col = colById.get(columnId);
    if (!col || col.kind !== "relation" || !col.relationTargetDatabaseId) {
      throw badRequest(`Invalid relation column "${columnId}"`);
    }

    const isForward = col.isCanonicalEdgeOwner;
    const canonicalColumnId = isForward ? col.id : col.pairedColumnId;
    if (!canonicalColumnId) {
      throw badRequest(`Relation column "${col.key}" is missing canonical pairing metadata`);
    }

    let pairedCol: RecordColumnRow | undefined = col.pairedColumnId
      ? colById.get(col.pairedColumnId)
      : undefined;
    if (!pairedCol && col.pairedColumnId) {
      const [loaded] = await tx
        .select()
        .from(recordColumns)
        .where(
          and(
            eq(recordColumns.companyId, companyId),
            eq(recordColumns.id, col.pairedColumnId),
          ),
        )
        .limit(1);
      pairedCol = loaded;
    }

    const currentRows = isForward
      ? await tx
          .select({ targetId: recordRelations.toRecordId })
          .from(recordRelations)
          .innerJoin(
            records,
            and(eq(records.id, recordRelations.toRecordId), isNull(records.archivedAt)),
          )
          .where(
            and(
              eq(recordRelations.companyId, companyId),
              eq(recordRelations.canonicalColumnId, canonicalColumnId),
              eq(recordRelations.fromRecordId, sourceRecordId),
            ),
          )
          .orderBy(asc(recordRelations.fromPosition), asc(recordRelations.createdAt))
      : await tx
          .select({ targetId: recordRelations.fromRecordId })
          .from(recordRelations)
          .innerJoin(
            records,
            and(eq(records.id, recordRelations.fromRecordId), isNull(records.archivedAt)),
          )
          .where(
            and(
              eq(recordRelations.companyId, companyId),
              eq(recordRelations.canonicalColumnId, canonicalColumnId),
              eq(recordRelations.toRecordId, sourceRecordId),
            ),
          )
          .orderBy(asc(recordRelations.toPosition), asc(recordRelations.createdAt));

    const accessMode = entryAccessModes[entryIdx]!;
    let canReadTargetDatabase = true;
    if (accessMode !== "none") {
      const targetDb = targetDbById.get(col.relationTargetDatabaseId);
      if (targetDb) {
        const targetPermRows = targetPermRowsByDbId.get(targetDb.id);
        if (targetPermRows === undefined) {
          throw new Error(
            `Missing preloaded permission rows for relation target database "${targetDb.id}"`,
          );
        }
        if (isLowTrustRecordActor(actor)) {
          await assertDatabasePermission(tx, targetDb, actor, "read", targetPermRows);
          await assertDatabasePermission(tx, targetDb, actor, "update", targetPermRows);
        } else if (accessMode === "assert_read") {
          await assertDatabasePermission(tx, targetDb, actor, "read", targetPermRows);
        } else {
          canReadTargetDatabase = evaluateEffectivePermissions(
            actor,
            targetDb,
            targetPermRows,
          ).read;
        }
      }
    }

    const currentTargetIds = currentRows.map((r) => r.targetId);
    let desiredTargetIds: string[];

    if (op.mode === "replace") {
      desiredTargetIds = await resolveTargetRecordIdsInTx({
        tx,
        companyId,
        targetDatabaseId: col.relationTargetDatabaseId,
        rawTargets: op.targets,
        col,
        actor,
      });
    } else {
      const addIds =
        op.add.length > 0
          ? await resolveTargetRecordIdsInTx({
              tx,
              companyId,
              targetDatabaseId: col.relationTargetDatabaseId,
              rawTargets: op.add,
              col,
              fieldPath: `properties.${col.key}.add`,
              actor,
            })
          : [];
      let removeSet: Set<string>;
      if (op.remove.length === 0) {
        removeSet = new Set<string>();
      } else if (!canReadTargetDatabase) {
        const currentByLower = new Map(currentTargetIds.map((id) => [id.toLowerCase(), id]));
        removeSet = new Set<string>();
        for (let idx = 0; idx < op.remove.length; idx += 1) {
          const raw = op.remove[idx]!.trim().toLowerCase();
          const linkedId = currentByLower.get(raw);
          if (!linkedId) {
            throw new RecordPropertiesValidationError([
              {
                path: `properties.${col.key}.remove[${idx}]`,
                columnKey: col.key,
                columnId: col.id,
                code: "invalid_type",
                message: `Related target record "${op.remove[idx]!.trim()}" is not linked on "${col.key}"`,
              },
            ]);
          }
          removeSet.add(linkedId);
        }
      } else {
        removeSet = new Set(
          await resolveTargetRecordIdsInTx({
            tx,
            companyId,
            targetDatabaseId: col.relationTargetDatabaseId,
            rawTargets: op.remove,
            col,
            fieldPath: `properties.${col.key}.remove`,
            actor,
          }),
        );
      }

      const kept = currentTargetIds.filter((id) => !removeSet.has(id));
      desiredTargetIds = [...kept];
      for (const addId of addIds) {
        if (!desiredTargetIds.includes(addId)) {
          desiredTargetIds.push(addId);
        }
      }
    }

    const thisCardinality = col.config?.cardinality ?? "many";
    if (col.required && desiredTargetIds.length === 0) {
      throw new RecordPropertiesValidationError([
        {
          path: `properties.${col.key}`,
          columnKey: col.key,
          columnId: col.id,
          code: "required",
          message: `Required relation column "${col.name}" (${col.key}) must have at least one linked record`,
        },
      ]);
    }
    if (thisCardinality === "one" && desiredTargetIds.length > 1) {
      throw new RecordPropertiesValidationError([
        {
          path: `properties.${col.key}`,
          columnKey: col.key,
          columnId: col.id,
          code: "cardinality_exceeded",
          message: `Relation column "${col.name}" (${col.key}) has cardinality "one" and accepts at most one linked record`,
        },
      ]);
    }

    const reverseCardinality = pairedCol?.config?.cardinality ?? "many";
    if (reverseCardinality === "one" && desiredTargetIds.length > 0) {
      for (const targetId of [...desiredTargetIds].sort()) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${canonicalColumnId}), hashtext(${targetId}))`,
        );
      }
      const conflictingEdges = isForward
        ? await tx
            .select({ targetId: recordRelations.toRecordId })
            .from(recordRelations)
            .innerJoin(
              records,
              and(eq(records.id, recordRelations.fromRecordId), isNull(records.archivedAt)),
            )
            .where(
              and(
                eq(recordRelations.companyId, companyId),
                eq(recordRelations.canonicalColumnId, canonicalColumnId),
                inArray(recordRelations.toRecordId, desiredTargetIds),
                ne(recordRelations.fromRecordId, sourceRecordId),
              ),
            )
            .limit(1)
        : await tx
            .select({ targetId: recordRelations.fromRecordId })
            .from(recordRelations)
            .innerJoin(
              records,
              and(eq(records.id, recordRelations.toRecordId), isNull(records.archivedAt)),
            )
            .where(
              and(
                eq(recordRelations.companyId, companyId),
                eq(recordRelations.canonicalColumnId, canonicalColumnId),
                inArray(recordRelations.fromRecordId, desiredTargetIds),
                ne(recordRelations.toRecordId, sourceRecordId),
              ),
            )
            .limit(1);

      if (conflictingEdges.length > 0) {
        throw new RecordPropertiesValidationError([
          {
            path: `properties.${col.key}`,
            columnKey: col.key,
            columnId: col.id,
            code: "cardinality_exceeded",
            message: `Target record is already linked to another record on single-cardinality reverse relation "${pairedCol?.name ?? "reverse"}"`,
          },
        ]);
      }
    }

    if (isForward) {
      if (desiredTargetIds.length === 0) {
        await tx
          .delete(recordRelations)
          .where(
            and(
              eq(recordRelations.companyId, companyId),
              eq(recordRelations.canonicalColumnId, canonicalColumnId),
              eq(recordRelations.fromRecordId, sourceRecordId),
            ),
          );
      } else {
        await tx
          .delete(recordRelations)
          .where(
            and(
              eq(recordRelations.companyId, companyId),
              eq(recordRelations.canonicalColumnId, canonicalColumnId),
              eq(recordRelations.fromRecordId, sourceRecordId),
              sql`${recordRelations.toRecordId} NOT IN (${sql.join(
                desiredTargetIds.map((id) => sql`${id}::uuid`),
                sql`, `,
              )})`,
            ),
          );
      }
    } else if (desiredTargetIds.length === 0) {
      await tx
        .delete(recordRelations)
        .where(
          and(
            eq(recordRelations.companyId, companyId),
            eq(recordRelations.canonicalColumnId, canonicalColumnId),
            eq(recordRelations.toRecordId, sourceRecordId),
          ),
        );
    } else {
      await tx
        .delete(recordRelations)
        .where(
          and(
            eq(recordRelations.companyId, companyId),
            eq(recordRelations.canonicalColumnId, canonicalColumnId),
            eq(recordRelations.toRecordId, sourceRecordId),
            sql`${recordRelations.fromRecordId} NOT IN (${sql.join(
              desiredTargetIds.map((id) => sql`${id}::uuid`),
              sql`, `,
            )})`,
          ),
        );
    }

    const now = new Date();
    for (let idx = 0; idx < desiredTargetIds.length; idx += 1) {
      const targetId = desiredTargetIds[idx]!;
      const fromRecordId = isForward ? sourceRecordId : targetId;
      const toRecordId = isForward ? targetId : sourceRecordId;

      if (isForward) {
        await tx
          .insert(recordRelations)
          .values({
            companyId,
            canonicalColumnId,
            fromRecordId,
            toRecordId,
            fromPosition: idx,
            toPosition: 0,
            createdByUserId: actor?.userId ?? null,
            createdByAgentId: actor?.agentId ?? null,
            createdAt: now,
          })
          .onConflictDoUpdate({
            target: [
              recordRelations.canonicalColumnId,
              recordRelations.fromRecordId,
              recordRelations.toRecordId,
            ],
            set: { fromPosition: idx },
          });
      } else {
        await tx
          .insert(recordRelations)
          .values({
            companyId,
            canonicalColumnId,
            fromRecordId,
            toRecordId,
            fromPosition: 0,
            toPosition: idx,
            createdByUserId: actor?.userId ?? null,
            createdByAgentId: actor?.agentId ?? null,
            createdAt: now,
          })
          .onConflictDoUpdate({
            target: [
              recordRelations.canonicalColumnId,
              recordRelations.fromRecordId,
              recordRelations.toRecordId,
            ],
            set: { toPosition: idx },
          });
      }
    }
  }
}

export async function modifyRecordRelationsInTx(params: {
  tx: DbOrTx;
  companyId: string;
  database: RecordDatabaseRow;
  recordRow: CompanyRecordRow;
  input: ModifyRecordRelationsInput;
  action: "add" | "remove";
  actor?: RecordServiceActor;
  newlySatisfiedIds?: string[];
}): Promise<CompanyRecordDetail> {
  const { tx, companyId, database, recordRow, input, action, actor } = params;
  const [permissionRows, activeColumns] = await Promise.all([
    loadDatabasePermissionRows(tx, companyId, database.id),
    loadActiveColumnsForDatabase(tx, companyId, database.id),
  ]);
  await assertDatabasePermission(tx, database, actor, "update", permissionRows);

  if (
    input.expectedGeneration !== undefined &&
    recordRow.generation !== input.expectedGeneration
  ) {
    const currentDetail = await hydrateCompanyRecordDetailInTx({
      tx,
      companyId,
      database,
      recordRow,
      activeColumns,
      actor,
    });
    throw new RecordGenerationConflictError(currentDetail);
  }

  const colRef = decodeRefParam(input.column);
  const col = activeColumns.find(
    (c) => (isUuid(colRef) && c.id === colRef) || c.key === colRef.toLowerCase(),
  );
  if (!col) {
    throw badRequest(`Unknown active column "${input.column}" in database "${database.path}"`);
  }
  if (col.kind !== "relation") {
    throw badRequest(`Column "${col.name}" (${col.key}) is not a relation column`);
  }

  const beforeRelations = await loadOneHopRelationsInTx(
    tx,
    companyId,
    recordRow.id,
    activeColumns,
  );

  await applyRelationOperationsInTx({
    tx,
    companyId,
    sourceRecordId: recordRow.id,
    activeColumns,
    relations: {
      [col.id]: {
        mode: "patch",
        add: action === "add" ? input.targetRecords : [],
        remove: action === "remove" ? input.targetRecords : [],
      },
    },
    actor,
  });

  const now = new Date();
  const writeSourceTrust = resolveRecordWriteSourceTrust(actor);
  const [updatedRecord] = await tx
    .update(records)
    .set({
      generation: recordRow.generation + 1,
      ...(writeSourceTrust ? { sourceTrust: writeSourceTrust } : {}),
      updatedByUserId: actor?.userId ?? null,
      updatedByAgentId: actor?.agentId ?? null,
      updatedAt: now,
    })
    .where(
      and(
        eq(records.id, recordRow.id),
        eq(records.generation, recordRow.generation),
      ),
    )
    .returning();

  if (!updatedRecord) {
    const [freshRow] = await tx
      .select()
      .from(records)
      .where(eq(records.id, recordRow.id))
      .limit(1);
    const currentDetail = await hydrateCompanyRecordDetailInTx({
      tx,
      companyId,
      database,
      recordRow: freshRow ?? recordRow,
      activeColumns,
      actor,
    });
    throw new RecordGenerationConflictError(currentDetail);
  }

  const afterRelations = await loadOneHopRelationsInTx(
    tx,
    companyId,
    updatedRecord.id,
    activeColumns,
  );
  const beforeColIds =
    extractRelationTargetIdsByColId(beforeRelations, activeColumns).get(col.id) ?? [];
  const afterColIds =
    extractRelationTargetIdsByColId(afterRelations, activeColumns).get(col.id) ?? [];
  const beforeSet = new Set(beforeColIds);
  const afterSet = new Set(afterColIds);
  const addedRelIds = afterColIds.filter((id) => !beforeSet.has(id));
  const removedRelIds = beforeColIds.filter((id) => !afterSet.has(id));
  if (addedRelIds.length > 0 || removedRelIds.length > 0) {
    await appendRecordChangeInTx({
      tx,
      companyId,
      databaseId: database.id,
      recordId: updatedRecord.id,
      generation: updatedRecord.generation,
      eventKind: "relations_changed",
      changes: [
        {
          colId: col.id,
          colKey: col.key,
          colName: col.name,
          kind: "relation",
          added: addedRelIds,
          removed: removedRelIds,
        },
      ],
      actor,
      createdAt: now,
    });
  }

  const patchedCoord = await onRecordPatchedInTx({
    tx,
    companyId,
    database,
    beforeRow: recordRow,
    beforeRelations,
    afterRow: updatedRecord,
    activeColumns,
    afterDocMeta: "unchanged",
    afterRelations,
  });
  const targetUuids = input.targetRecords.filter((id) => isUuid(id));
  const targetDepRes =
    targetUuids.length > 0
      ? await reconcileDependentsForEntityInTx({
          tx,
          companyId,
          recordIds: targetUuids,
        })
      : { newlySatisfiedRecordRequirementIds: [] };
  params.newlySatisfiedIds?.push(
    ...patchedCoord.newlySatisfiedRecordRequirementIds,
    ...targetDepRes.newlySatisfiedRecordRequirementIds,
  );

  return hydrateCompanyRecordDetailInTx({
    tx,
    companyId,
    database,
    recordRow: updatedRecord,
    activeColumns,
    actor,
    permissionRows,
  });
}
