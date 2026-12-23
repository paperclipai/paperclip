import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  agents,
  companyMemberships,
  documentRevisions,
  documents,
  instanceUserRoles,
  issueRelations,
  issues,
  projects,
  recordDatabasePermissions,
  recordDatabases,
  recordRequirements,
  records,
  responsibilities,
  responsibilityDatabaseLinks,
  responsibilityLinks,
  responsibilityPermissions,
  routineRuns,
  type Db,
  type RecordDatabasePermissionRow,
  type RecordDatabaseRow,
  type ResponsibilityPermissionRow,
} from "@paperclipai/db";
import type {
  CreateCoordinatedTasksInput,
  ResponsibilityAccessMode,
  ResponsibilityPermissionDto,
  ResponsibilityPermissionPrincipalType,
} from "@paperclipai/shared";
import { badRequest, forbidden, notFound } from "../../errors.js";
import { assertAssignableAgent } from "../agent-assignability.js";
import { authorizationService } from "../authorization.js";
import { getActorTeamIds } from "../authorization-read-scope.js";
import {
  assertDatabasePermission,
  evaluateEffectivePermissions,
  toAuthorizationActorForRecords,
  type DbOrTx,
  type RecordServiceActor,
} from "../records/common.js";
import { resolveDatabaseOrThrow } from "../records/databases.js";

const SKILL_REF_RE = /(?:^|[\s(`])(?:\/|\$)([a-z0-9][a-z0-9_-]{1,80})\b/gi;

export function extractReferencedSkillSlugs(
  texts: ReadonlyArray<string | null | undefined>,
): string[] {
  const found = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    SKILL_REF_RE.lastIndex = 0;
    let match: RegExpExecArray | null = null;
    while ((match = SKILL_REF_RE.exec(text)) !== null) {
      const slug = match[1]?.toLowerCase();
      if (slug) found.add(slug);
    }
  }
  return [...found];
}

export function evaluateResponsibilityEffectivePermissions(params: {
  actor?: RecordServiceActor;
  responsibility: {
    ownerUserId: string;
    ownerTeamId?: string | null;
    accessMode: ResponsibilityAccessMode;
  };
  permissionRows: readonly Pick<
    ResponsibilityPermissionRow,
    "principalType" | "principalId" | "canRead" | "canEdit" | "canManage"
  >[];
  actorTeamIds?: readonly string[];
}): { read: boolean; edit: boolean; manage: boolean } {
  const { actor, responsibility, permissionRows } = params;
  const actorTeamIds = params.actorTeamIds ?? [];
  if (!actor) return { read: true, edit: true, manage: true };

  const isViewer =
    actor.actorType === "user" &&
    actor.membershipRole === "viewer" &&
    !actor.isInstanceAdmin &&
    !actor.isLocalImplicit;

  const isDirectOwner =
    actor.actorType === "user" &&
    Boolean(actor.userId && actor.userId === responsibility.ownerUserId);

  const isRestrictedOrTeamScoped =
    responsibility.accessMode === "restricted" || Boolean(responsibility.ownerTeamId);

  // Team-scoped and restricted responsibilities never grant silent admin/owner
  // inheritance; non-member admins must use explicit audited break-glass.
  const isPrivilegedOwner =
    isDirectOwner ||
    (!isRestrictedOrTeamScoped &&
      actor.actorType === "user" &&
      (Boolean(actor.isLocalImplicit) ||
        Boolean(actor.isInstanceAdmin) ||
        actor.membershipRole === "owner"));

  if (isPrivilegedOwner && !isViewer) {
    return { read: true, edit: true, manage: true };
  }

  const direct = permissionRows.find((row) => {
    if (actor.actorType === "user" && actor.userId) {
      return row.principalType === "user" && row.principalId === actor.userId;
    }
    if (actor.actorType === "agent" && actor.agentId) {
      return row.principalType === "agent" && row.principalId === actor.agentId;
    }
    return false;
  });

  if (direct) {
    return {
      read: direct.canRead,
      edit: isViewer ? false : direct.canEdit,
      manage: isViewer ? false : direct.canManage,
    };
  }

  const teamMatches =
    actorTeamIds.length > 0
      ? permissionRows.filter(
          (r) => r.principalType === "team" && actorTeamIds.includes(r.principalId),
        )
      : [];
  if (teamMatches.length > 0) {
    return {
      read: teamMatches.some((r) => r.canRead),
      edit: isViewer ? false : teamMatches.some((r) => r.canEdit),
      manage: isViewer ? false : teamMatches.some((r) => r.canManage),
    };
  }

  if (responsibility.ownerTeamId && actorTeamIds.includes(responsibility.ownerTeamId)) {
    return {
      read: true,
      edit: !isViewer,
      manage: !isViewer,
    };
  }

  const roleTokens = new Set<string>(["*"]);
  if (actor.actorType === "user") {
    roleTokens.add("user");
    if (actor.membershipRole) roleTokens.add(actor.membershipRole.toLowerCase());
  } else {
    roleTokens.add("agent");
    if (actor.agentRole) roleTokens.add(actor.agentRole.toLowerCase());
  }

  const roleMatches = permissionRows.filter(
    (r) => r.principalType === "member_role" && roleTokens.has(r.principalId.toLowerCase()),
  );
  if (roleMatches.length > 0) {
    return {
      read: roleMatches.some((r) => r.canRead),
      edit: isViewer ? false : roleMatches.some((r) => r.canEdit),
      manage: isViewer ? false : roleMatches.some((r) => r.canManage),
    };
  }

  if (responsibility.accessMode === "restricted") {
    return { read: false, edit: false, manage: false };
  }

  return {
    read: true,
    edit: !isViewer,
    manage: actor.actorType === "user" && actor.membershipRole === "admin",
  };
}

async function resolveActorTeamIdsForResponsibility(
  tx: DbOrTx,
  companyId: string,
  actor?: RecordServiceActor,
): Promise<string[]> {
  if (!actor) return [];
  if (actor.actorType === "agent" && actor.agentId) {
    return getActorTeamIds(tx as unknown as Db, companyId, "agent", actor.agentId);
  }
  if (actor.actorType === "user" && actor.userId) {
    return getActorTeamIds(tx as unknown as Db, companyId, "user", actor.userId);
  }
  return [];
}

export async function assertResponsibilityCoordinationAccessInTx(params: {
  tx: DbOrTx;
  responsibilityId: string;
  companyId?: string;
  actor?: RecordServiceActor;
  action: "read" | "edit" | "manage";
}) {
  const { tx, responsibilityId, companyId, actor, action } = params;
  const [resp] = await tx
    .select()
    .from(responsibilities)
    .where(
      companyId
        ? and(eq(responsibilities.id, responsibilityId), eq(responsibilities.companyId, companyId))
        : eq(responsibilities.id, responsibilityId),
    )
    .limit(1);
  if (!resp) throw notFound("Responsibility not found");

  const [permRows, actorTeamIds] = await Promise.all([
    tx
      .select()
      .from(responsibilityPermissions)
      .where(
        and(
          eq(responsibilityPermissions.companyId, resp.companyId),
          eq(responsibilityPermissions.responsibilityId, resp.id),
        ),
      ),
    resolveActorTeamIdsForResponsibility(tx, resp.companyId, actor),
  ]);

  const effective = evaluateResponsibilityEffectivePermissions({
    actor,
    responsibility: {
      ownerUserId: resp.ownerUserId,
      ownerTeamId: resp.ownerTeamId ?? null,
      accessMode: (resp.accessMode ?? "company_open") as ResponsibilityAccessMode,
    },
    permissionRows: permRows,
    actorTeamIds,
  });

  if (!effective[action]) {
    if (action === "read" && (resp.accessMode === "restricted" || Boolean(resp.ownerTeamId))) {
      throw notFound("Responsibility not found");
    }
    throw forbidden(`Permission denied: cannot ${action} responsibility`, {
      code: "responsibility_permission_denied",
      action,
    });
  }

  return { responsibility: resp, effective, permRows };
}

export async function filterReadableResponsibilityIdsInTx(
  tx: DbOrTx,
  companyId: string,
  responsibilityIds: readonly string[],
  actor?: RecordServiceActor,
): Promise<Set<string>> {
  const uniqueIds = [...new Set(responsibilityIds.filter(Boolean))];
  const readable = new Set<string>();
  if (uniqueIds.length === 0) return readable;

  const [respRows, actorTeamIds] = await Promise.all([
    tx
      .select({
        id: responsibilities.id,
        ownerUserId: responsibilities.ownerUserId,
        ownerTeamId: responsibilities.ownerTeamId,
        accessMode: responsibilities.accessMode,
      })
      .from(responsibilities)
      .where(
        and(
          eq(responsibilities.companyId, companyId),
          inArray(responsibilities.id, uniqueIds),
        ),
      ),
    resolveActorTeamIdsForResponsibility(tx, companyId, actor),
  ]);
  if (respRows.length === 0) return readable;

  const permRows = await tx
    .select()
    .from(responsibilityPermissions)
    .where(
      and(
        eq(responsibilityPermissions.companyId, companyId),
        inArray(
          responsibilityPermissions.responsibilityId,
          respRows.map((r) => r.id),
        ),
      ),
    );
  const permsByRespId = new Map<string, ResponsibilityPermissionRow[]>();
  for (const row of permRows) {
    const list = permsByRespId.get(row.responsibilityId) ?? [];
    list.push(row);
    permsByRespId.set(row.responsibilityId, list);
  }

  for (const resp of respRows) {
    const effective = evaluateResponsibilityEffectivePermissions({
      actor,
      responsibility: {
        ownerUserId: resp.ownerUserId,
        ownerTeamId: resp.ownerTeamId ?? null,
        accessMode: (resp.accessMode ?? "company_open") as ResponsibilityAccessMode,
      },
      permissionRows: permsByRespId.get(resp.id) ?? [],
      actorTeamIds,
    });
    if (effective.read) readable.add(resp.id);
  }
  return readable;
}

export async function putResponsibilityStandards(
  db: Db,
  responsibilityId: string,
  markdown: string,
  actor?: RecordServiceActor,
  options?: { directedByUserId?: string | null },
): Promise<{
  responsibilityId: string;
  standardsDocumentId: string;
  standardsMarkdown: string;
  revisionNumber: number;
}> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    let responsibility: typeof responsibilities.$inferSelect;

    if (actor?.actorType === "agent") {
      const [respRow] = await tx.select().from(responsibilities).where(eq(responsibilities.id, responsibilityId)).limit(1);
      if (!respRow) throw notFound("Responsibility not found");
      responsibility = respRow;

      const directedUserId = options?.directedByUserId ?? null;
      if (directedUserId) {
        const personActor = await resolveBoardUserRecordActor(tx, responsibility.companyId, directedUserId);
        const { effective: personEffective } = await assertResponsibilityCoordinationAccessInTx({
          tx,
          responsibilityId,
          companyId: responsibility.companyId,
          actor: personActor,
          action: "edit",
        });
        if (responsibility.status === "active" && !personEffective.manage) {
          throw forbidden(
            "Only the responsibility owner or a company admin can direct an agent to update Standards on an active responsibility",
            { code: "responsibility_standards_agent_denied" },
          );
        }
      } else {
        await assertResponsibilityCoordinationAccessInTx({
          tx,
          responsibilityId,
          companyId: responsibility.companyId,
          actor,
          action: "edit",
        });
        if (responsibility.status === "active") {
          throw forbidden(
            "On an active responsibility an undirected agent run cannot modify Standards; a board user or a run directed by the responsibility owner must update Standards",
            { code: "responsibility_standards_agent_denied" },
          );
        }
        if (responsibility.status !== "proposed") {
          throw forbidden("Agents can only draft Standards on proposed responsibilities", {
            code: "responsibility_standards_agent_denied",
          });
        }
        const ownsProposal = Boolean(
          actor.agentId && (responsibility.proposedByAgentId === actor.agentId || responsibility.runByAgentId === actor.agentId),
        );
        if (!ownsProposal) {
          throw forbidden("Only the agent that proposed or runs this responsibility can update its Standards", {
            code: "responsibility_standards_agent_denied",
          });
        }
      }
    } else {
      const checked = await assertResponsibilityCoordinationAccessInTx({
        tx,
        responsibilityId,
        actor,
        action: "edit",
      });
      responsibility = checked.responsibility;
    }

    const now = new Date();
    const docTitle = `${responsibility.title} — Standards`;

    if (responsibility.standardsDocumentId) {
      const [existingDoc] = await tx
        .select()
        .from(documents)
        .where(
          and(
            eq(documents.companyId, responsibility.companyId),
            eq(documents.id, responsibility.standardsDocumentId),
          ),
        )
        .limit(1);

      if (existingDoc) {
        const nextRevNumber = existingDoc.latestRevisionNumber + 1;
        const [rev] = await tx
          .insert(documentRevisions)
          .values({
            companyId: responsibility.companyId,
            documentId: existingDoc.id,
            revisionNumber: nextRevNumber,
            title: docTitle,
            format: "markdown",
            body: markdown,
            createdByUserId: actor?.userId ?? null,
            createdByAgentId: actor?.agentId ?? null,
            createdAt: now,
          })
          .returning();

        await tx
          .update(documents)
          .set({
            title: docTitle,
            latestBody: markdown,
            latestRevisionId: rev!.id,
            latestRevisionNumber: nextRevNumber,
            updatedByUserId: actor?.userId ?? null,
            updatedByAgentId: actor?.agentId ?? null,
            updatedAt: now,
          })
          .where(eq(documents.id, existingDoc.id));

        await tx
          .update(responsibilities)
          .set({ updatedAt: now })
          .where(eq(responsibilities.id, responsibility.id));

        return {
          responsibilityId: responsibility.id,
          standardsDocumentId: existingDoc.id,
          standardsMarkdown: markdown,
          revisionNumber: nextRevNumber,
        };
      }
    }

    const [createdDoc] = await tx
      .insert(documents)
      .values({
        companyId: responsibility.companyId,
        title: docTitle,
        format: "markdown",
        latestBody: markdown,
        latestRevisionNumber: 1,
        createdByUserId: actor?.userId ?? null,
        createdByAgentId: actor?.agentId ?? null,
        updatedByUserId: actor?.userId ?? null,
        updatedByAgentId: actor?.agentId ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    const [rev] = await tx
      .insert(documentRevisions)
      .values({
        companyId: responsibility.companyId,
        documentId: createdDoc!.id,
        revisionNumber: 1,
        title: docTitle,
        format: "markdown",
        body: markdown,
        createdByUserId: actor?.userId ?? null,
        createdByAgentId: actor?.agentId ?? null,
        createdAt: now,
      })
      .returning();

    await tx
      .update(documents)
      .set({ latestRevisionId: rev!.id })
      .where(eq(documents.id, createdDoc!.id));

    await tx
      .update(responsibilities)
      .set({
        standardsDocumentId: createdDoc!.id,
        updatedAt: now,
      })
      .where(eq(responsibilities.id, responsibility.id));

    return {
      responsibilityId: responsibility.id,
      standardsDocumentId: createdDoc!.id,
      standardsMarkdown: markdown,
      revisionNumber: 1,
    };
  });
}

export async function putResponsibilityPermissions(
  db: Db,
  responsibilityId: string,
  input: {
    accessMode: ResponsibilityAccessMode;
    permissions?: ReadonlyArray<{
      principalType: ResponsibilityPermissionPrincipalType;
      principalId: string;
      canRead: boolean;
      canEdit: boolean;
      canManage: boolean;
    }>;
  },
  actor?: RecordServiceActor,
): Promise<{ accessMode: ResponsibilityAccessMode; permissions: ResponsibilityPermissionDto[] }> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const { responsibility, permRows } = await assertResponsibilityCoordinationAccessInTx({
      tx,
      responsibilityId,
      actor,
      action: "manage",
    });
    const now = new Date();
    await tx
      .update(responsibilities)
      .set({ accessMode: input.accessMode, updatedAt: now })
      .where(eq(responsibilities.id, responsibility.id));

    let effectiveRows: ResponsibilityPermissionRow[] = permRows;
    if (input.permissions !== undefined) {
      await tx
        .delete(responsibilityPermissions)
        .where(
          and(
            eq(responsibilityPermissions.companyId, responsibility.companyId),
            eq(responsibilityPermissions.responsibilityId, responsibility.id),
          ),
        );
      effectiveRows = input.permissions.length > 0
        ? await tx
            .insert(responsibilityPermissions)
            .values(
              input.permissions.map((p) => ({
                companyId: responsibility.companyId, responsibilityId: responsibility.id,
                principalType: p.principalType, principalId: p.principalId,
                canRead: p.canRead, canEdit: p.canEdit, canManage: p.canManage, createdAt: now, updatedAt: now,
              })),
            )
            .returning()
        : [];
    }

    return {
      accessMode: input.accessMode,
      permissions: effectiveRows.map((r) => ({
        id: r.id, companyId: r.companyId, responsibilityId: r.responsibilityId,
        principalType: r.principalType, principalId: r.principalId,
        canRead: r.canRead, canEdit: r.canEdit, canManage: r.canManage,
        createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
      })),
    };
  });
}

export async function attachDatabaseToResponsibility(
  db: Db,
  responsibilityId: string,
  dbRef: string,
  actor?: RecordServiceActor,
): Promise<{ responsibilityId: string; databaseId: string; created: boolean }> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const { responsibility } = await assertResponsibilityCoordinationAccessInTx({
      tx,
      responsibilityId,
      actor,
      action: "edit",
    });
    const database = await resolveDatabaseOrThrow(tx, responsibility.companyId, dbRef);
    await assertDatabasePermission(tx, database, actor, "read");
    const [maxPos] = await tx
      .select({ max: sql<number>`coalesce(max(${responsibilityDatabaseLinks.position}), -1)::int` })
      .from(responsibilityDatabaseLinks)
      .where(eq(responsibilityDatabaseLinks.responsibilityId, responsibility.id));
    const [inserted] = await tx
      .insert(responsibilityDatabaseLinks)
      .values({
        companyId: responsibility.companyId,
        responsibilityId: responsibility.id,
        databaseId: database.id,
        position: (maxPos?.max ?? -1) + 1,
        createdByUserId: actor?.userId ?? null,
        createdByAgentId: actor?.agentId ?? null,
      })
      .onConflictDoNothing({
        target: [responsibilityDatabaseLinks.responsibilityId, responsibilityDatabaseLinks.databaseId],
      })
      .returning();

    return {
      responsibilityId: responsibility.id,
      databaseId: database.id,
      created: Boolean(inserted),
    };
  });
}

export async function detachDatabaseFromResponsibility(
  db: Db,
  responsibilityId: string,
  dbRef: string,
  actor?: RecordServiceActor,
  options?: { directedByUserId?: string | null },
): Promise<boolean> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    let responsibility: typeof responsibilities.$inferSelect;
    let effectiveDbActor = actor;
    if (actor?.actorType === "agent") {
      const [respRow] = await tx.select().from(responsibilities).where(eq(responsibilities.id, responsibilityId)).limit(1);
      if (!respRow) throw notFound("Responsibility not found");
      if (!options?.directedByUserId) {
        throw forbidden("Undirected agent runs cannot unlink databases from a responsibility");
      }
      const personActor = await resolveBoardUserRecordActor(tx, respRow.companyId, options.directedByUserId);
      await assertResponsibilityCoordinationAccessInTx({
        tx, responsibilityId, companyId: respRow.companyId, actor: personActor, action: "edit",
      });
      responsibility = respRow;
      effectiveDbActor = personActor;
    } else {
      const checked = await assertResponsibilityCoordinationAccessInTx({ tx, responsibilityId, actor, action: "edit" });
      responsibility = checked.responsibility;
    }
    const database = await resolveDatabaseOrThrow(tx, responsibility.companyId, dbRef, { includeArchived: true });
    await assertDatabasePermission(tx, database, effectiveDbActor, "read");

    const removed = await tx
      .delete(responsibilityDatabaseLinks)
      .where(
        and(
          eq(responsibilityDatabaseLinks.companyId, responsibility.companyId),
          eq(responsibilityDatabaseLinks.responsibilityId, responsibility.id),
          eq(responsibilityDatabaseLinks.databaseId, database.id),
        ),
      )
      .returning({ id: responsibilityDatabaseLinks.id });

    return removed.length > 0;
  });
}

export async function loadResponsibilityStandardsForIssueInTx(
  tx: DbOrTx,
  companyId: string,
  issueId: string,
  actor?: RecordServiceActor,
): Promise<Array<{ responsibilityId: string; title: string; standardsMarkdown: string }>> {
  const directLinks = await tx
    .select({ responsibilityId: responsibilityLinks.responsibilityId })
    .from(responsibilityLinks)
    .where(
      and(
        eq(responsibilityLinks.companyId, companyId),
        eq(responsibilityLinks.issueId, issueId),
      ),
    );

  const routineLinks = await tx
    .select({ responsibilityId: responsibilityLinks.responsibilityId })
    .from(routineRuns)
    .innerJoin(
      responsibilityLinks,
      and(
        eq(responsibilityLinks.companyId, companyId),
        eq(responsibilityLinks.routineId, routineRuns.routineId),
      ),
    )
    .where(
      and(eq(routineRuns.companyId, companyId), eq(routineRuns.linkedIssueId, issueId)),
    );

  const candidateRespIds = [
    ...new Set([...directLinks, ...routineLinks].map((r) => r.responsibilityId)),
  ];
  if (candidateRespIds.length === 0) return [];

  let resolvedActor = actor;
  if (actor?.actorType === "agent" && actor.agentId && actor.agentRole === undefined) {
    const [agentRow] = await tx
      .select({ role: agents.role })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), eq(agents.id, actor.agentId)))
      .limit(1);
    resolvedActor = { ...actor, agentRole: agentRow?.role ?? null };
  }

  const respIds = resolvedActor
    ? [...(await filterReadableResponsibilityIdsInTx(tx, companyId, candidateRespIds, resolvedActor))]
    : candidateRespIds;
  if (respIds.length === 0) return [];

  const rows = await tx
    .select({
      id: responsibilities.id,
      title: responsibilities.title,
      body: documents.latestBody,
    })
    .from(responsibilities)
    .innerJoin(documents, eq(documents.id, responsibilities.standardsDocumentId))
    .where(
      and(
        eq(responsibilities.companyId, companyId),
        inArray(responsibilities.id, respIds),
        eq(responsibilities.status, "active"),
        ...(actor ? [] : [eq(responsibilities.accessMode, "company_open")]),
      ),
    );

  return rows
    .filter((r) => r.body.trim().length > 0)
    .map((r) => ({
      responsibilityId: r.id,
      title: r.title,
      standardsMarkdown: r.body,
    }));
}

export async function filterReadableDatabaseIdsInTx(
  tx: DbOrTx,
  companyId: string,
  databaseIds: readonly string[],
  actor?: RecordServiceActor,
): Promise<Set<string>> {
  const uniqueIds = [...new Set(databaseIds)];
  if (uniqueIds.length === 0) return new Set();
  if (!actor) return new Set(uniqueIds);

  const [dbRows, permRows] = await Promise.all([
    tx
      .select()
      .from(recordDatabases)
      .where(and(eq(recordDatabases.companyId, companyId), inArray(recordDatabases.id, uniqueIds))),
    tx
      .select()
      .from(recordDatabasePermissions)
      .where(
        and(
          eq(recordDatabasePermissions.companyId, companyId),
          inArray(recordDatabasePermissions.databaseId, uniqueIds),
        ),
      ),
  ]);

  const permsByDb = new Map<string, RecordDatabasePermissionRow[]>();
  for (const p of permRows) {
    const list = permsByDb.get(p.databaseId) ?? [];
    list.push(p);
    permsByDb.set(p.databaseId, list);
  }

  const readable = new Set<string>();
  for (const dbRow of dbRows) {
    const effective = evaluateEffectivePermissions(actor, dbRow, permsByDb.get(dbRow.id) ?? []);
    if (effective.read) {
      readable.add(dbRow.id);
    }
  }
  return readable;
}

export async function resolveBoardUserRecordActor(
  tx: DbOrTx,
  companyId: string,
  userId: string,
): Promise<RecordServiceActor> {
  const isLocalImplicit = userId === "board" || userId === "local-board";
  if (isLocalImplicit) {
    return {
      actorType: "user",
      actorId: userId,
      userId,
      agentId: null,
      isLocalImplicit: true,
      isInstanceAdmin: false,
      membershipRole: "owner",
    };
  }

  const [adminRow, membershipRow] = await Promise.all([
    tx
      .select({ id: instanceUserRoles.id })
      .from(instanceUserRoles)
      .where(
        and(
          eq(instanceUserRoles.userId, userId),
          eq(instanceUserRoles.role, "instance_admin"),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null),
    tx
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
      .limit(1)
      .then((rows) => rows[0] ?? null),
  ]);

  return {
    actorType: "user",
    actorId: userId,
    userId,
    agentId: null,
    isLocalImplicit: false,
    isInstanceAdmin: Boolean(adminRow),
    membershipRole: membershipRow?.membershipRole ?? null,
  };
}

export async function assertCoordinatedTaskItemAuthorizedInTx(params: {
  tx: DbOrTx;
  companyId: string;
  item: CreateCoordinatedTasksInput["tasks"][number];
  actor?: RecordServiceActor;
  dbCache?: Map<string, RecordDatabaseRow>;
}): Promise<{ effectiveProjectId: string | null }> {
  const { tx, companyId, item, actor } = params;
  const dbCache = params.dbCache ?? new Map<string, RecordDatabaseRow>();

  const loadDb = async (databaseId: string): Promise<RecordDatabaseRow> => {
    const cached = dbCache.get(databaseId);
    if (cached) return cached;
    const row = await resolveDatabaseOrThrow(tx, companyId, databaseId, { includeArchived: true });
    dbCache.set(databaseId, row);
    return row;
  };

  if (
    actor?.actorType === "user" &&
    actor.membershipRole === "viewer" &&
    !actor.isInstanceAdmin &&
    !actor.isLocalImplicit
  ) {
    throw forbidden("Company viewers cannot create tasks", {
      code: "viewer_cannot_create_tasks",
    });
  }

  if (item.records?.length) {
    const recIds = [...new Set(item.records.map((r) => r.recordId))];
    const foundRecs = await tx
      .select({ id: records.id, databaseId: records.databaseId })
      .from(records)
      .where(and(eq(records.companyId, companyId), inArray(records.id, recIds)));
    if (foundRecs.length !== recIds.length) {
      throw notFound("One or more linked records were not found in this company");
    }
    const dbIds = [...new Set(foundRecs.map((r) => r.databaseId))];
    for (const dbId of dbIds) {
      const dbRow = await loadDb(dbId);
      await assertDatabasePermission(tx, dbRow, actor, "update");
    }
  }

  const fulfillIds = [...new Set(item.fulfillsRecordRequirementIds ?? [])];
  const blockerIds = [...new Set(item.blockedByRecordRequirementIds ?? [])];
  const allRrIds = [...new Set([...fulfillIds, ...blockerIds])];

  if (allRrIds.length > 0) {
    const foundRrs = await tx
      .select({ id: recordRequirements.id, databaseId: records.databaseId })
      .from(recordRequirements)
      .innerJoin(records, eq(records.id, recordRequirements.recordId))
      .where(
        and(
          eq(recordRequirements.companyId, companyId),
          inArray(recordRequirements.id, allRrIds),
        ),
      );
    if (foundRrs.length !== allRrIds.length) {
      throw notFound("One or more referenced record requirements were not found");
    }
    const fulfillSet = new Set(fulfillIds);
    for (const rr of foundRrs) {
      const dbRow = await loadDb(rr.databaseId);
      const action = fulfillSet.has(rr.id) ? "update" : "read";
      await assertDatabasePermission(tx, dbRow, actor, action);
    }
  }

  if (item.responsibilityId) {
    await assertResponsibilityCoordinationAccessInTx({
      tx,
      responsibilityId: item.responsibilityId,
      companyId,
      actor,
      action: "edit",
    });
  }

  let parentProjectId: string | null = null;
  const authz = actor ? authorizationService(tx as Db) : null;
  const authActor = actor ? toAuthorizationActorForRecords(actor, companyId) : null;

  if (item.parentId) {
    const [parentIssue] = await tx
      .select({ id: issues.id, projectId: issues.projectId })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.id, item.parentId)))
      .limit(1);
    if (!parentIssue) throw notFound("Parent issue not found");
    parentProjectId = parentIssue.projectId ?? null;

    if (authz && authActor) {
      const readDec = await authz.decide({
        actor: authActor,
        action: "issue:read",
        resource: { type: "issue", companyId, issueId: parentIssue.id },
      });
      if (!readDec.allowed) {
        throw forbidden(readDec.explanation || "Parent issue is not readable by this actor");
      }
      const mutateDec = await authz.decide({
        actor: authActor,
        action: "issue:mutate",
        resource: { type: "issue", companyId, issueId: parentIssue.id },
      });
      if (!mutateDec.allowed) {
        throw forbidden(mutateDec.explanation || "Parent issue cannot be modified by this actor");
      }
    }
  }

  const effectiveProjectId = item.projectId ?? parentProjectId ?? null;
  if (effectiveProjectId) {
    const [proj] = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.companyId, companyId), eq(projects.id, effectiveProjectId)))
      .limit(1);
    if (!proj) throw notFound("Project not found");

    if (authz && authActor) {
      const projDec = await authz.decide({
        actor: authActor,
        action: "project:read",
        resource: { type: "project", companyId, projectId: effectiveProjectId },
      });
      if (!projDec.allowed) {
        throw forbidden(projDec.explanation || "Project is not accessible to this actor");
      }
    }
  }

  if (item.blockedByIssueIds?.length) {
    const uniqueBlockers = [...new Set(item.blockedByIssueIds)];
    const foundBlockers = await tx
      .select({ id: issues.id })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), inArray(issues.id, uniqueBlockers)));
    if (foundBlockers.length !== uniqueBlockers.length) {
      throw notFound("One or more blocker issues were not found");
    }
    if (authz && authActor) {
      for (const b of foundBlockers) {
        const bDec = await authz.decide({
          actor: authActor,
          action: "issue:read",
          resource: { type: "issue", companyId, issueId: b.id },
        });
        if (!bDec.allowed) {
          throw forbidden(bDec.explanation || "Blocker issue is not readable by this actor");
        }
      }
    }
  }

  if (authz && authActor && (actor?.actorType === "agent" || Boolean(item.assigneeAgentId))) {
    const scope = {
      projectId: effectiveProjectId,
      parentIssueId: item.parentId ?? null,
      assigneeAgentId: item.assigneeAgentId ?? null,
      assigneeUserId: null,
    };
    const assignDec = await authz.decide({
      actor: authActor,
      action: "tasks:assign",
      resource: { type: "issue", companyId, ...scope },
      scope,
    });
    if (!assignDec.allowed) {
      throw forbidden(assignDec.explanation || "Missing permission: tasks:assign");
    }
  }

  if (item.assigneeAgentId) {
    await assertAssignableAgent(tx as Db, companyId, item.assigneeAgentId, { kind: "work" });
  }

  return { effectiveProjectId };
}

export async function lockRecordRequirementsForDedupInTx(
  tx: DbOrTx,
  companyId: string,
  recordRequirementIds: readonly string[],
): Promise<void> {
  const uniqueSorted = [...new Set(recordRequirementIds)].sort();
  if (uniqueSorted.length === 0) return;
  await (tx as Db)
    .select({ id: recordRequirements.id })
    .from(recordRequirements)
    .where(
      and(
        eq(recordRequirements.companyId, companyId),
        inArray(recordRequirements.id, uniqueSorted),
      ),
    )
    .orderBy(asc(recordRequirements.id))
    .for("update");
}
