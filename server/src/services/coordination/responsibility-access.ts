import { and, eq, inArray, sql } from "drizzle-orm";
import {
  documentRevisions,
  documents,
  responsibilities,
  responsibilityDatabaseLinks,
  responsibilityLinks,
  responsibilityPermissions,
  routineRuns,
  type Db,
  type ResponsibilityPermissionRow,
} from "@paperclipai/db";
import type {
  ResponsibilityAccessMode,
  ResponsibilityPermissionDto,
  ResponsibilityPermissionPrincipalType,
} from "@paperclipai/shared";
import { forbidden, notFound } from "../../errors.js";
import type { DbOrTx, RecordServiceActor } from "../records/common.js";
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
    accessMode: ResponsibilityAccessMode;
  };
  permissionRows: readonly Pick<
    ResponsibilityPermissionRow,
    "principalType" | "principalId" | "canRead" | "canEdit" | "canManage"
  >[];
}): { read: boolean; edit: boolean; manage: boolean } {
  const { actor, responsibility, permissionRows } = params;
  if (!actor) return { read: true, edit: true, manage: true };

  const isViewer =
    actor.actorType === "user" &&
    actor.membershipRole === "viewer" &&
    !actor.isInstanceAdmin &&
    !actor.isLocalImplicit;

  const isPrivilegedOwner =
    actor.actorType === "user" &&
    (Boolean(actor.isLocalImplicit) ||
      Boolean(actor.isInstanceAdmin) ||
      actor.membershipRole === "owner" ||
      Boolean(actor.userId && actor.userId === responsibility.ownerUserId));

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

export async function assertResponsibilityCoordinationAccessInTx(params: {
  tx: DbOrTx;
  responsibilityId: string;
  actor?: RecordServiceActor;
  action: "read" | "edit" | "manage";
}) {
  const { tx, responsibilityId, actor, action } = params;
  const [resp] = await tx
    .select()
    .from(responsibilities)
    .where(eq(responsibilities.id, responsibilityId))
    .limit(1);
  if (!resp) throw notFound("Responsibility not found");

  const permRows = await tx
    .select()
    .from(responsibilityPermissions)
    .where(
      and(
        eq(responsibilityPermissions.companyId, resp.companyId),
        eq(responsibilityPermissions.responsibilityId, resp.id),
      ),
    );

  const effective = evaluateResponsibilityEffectivePermissions({
    actor,
    responsibility: {
      ownerUserId: resp.ownerUserId,
      accessMode: (resp.accessMode ?? "company_open") as ResponsibilityAccessMode,
    },
    permissionRows: permRows,
  });

  if (!effective[action]) {
    throw forbidden(`Permission denied: cannot ${action} responsibility`, {
      code: "responsibility_permission_denied",
      action,
    });
  }

  return { responsibility: resp, effective, permRows };
}

export async function putResponsibilityStandards(
  db: Db,
  responsibilityId: string,
  markdown: string,
  actor?: RecordServiceActor,
): Promise<{
  responsibilityId: string;
  standardsDocumentId: string;
  standardsMarkdown: string;
  revisionNumber: number;
}> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const { responsibility } = await assertResponsibilityCoordinationAccessInTx({
      tx,
      responsibilityId,
      actor,
      action: "edit",
    });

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
    permissions: ReadonlyArray<{
      principalType: ResponsibilityPermissionPrincipalType;
      principalId: string;
      canRead: boolean;
      canEdit: boolean;
      canManage: boolean;
    }>;
  },
  actor?: RecordServiceActor,
): Promise<{
  accessMode: ResponsibilityAccessMode;
  permissions: ResponsibilityPermissionDto[];
}> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const { responsibility } = await assertResponsibilityCoordinationAccessInTx({
      tx,
      responsibilityId,
      actor,
      action: "manage",
    });

    const now = new Date();
    await tx
      .update(responsibilities)
      .set({
        accessMode: input.accessMode,
        updatedAt: now,
      })
      .where(eq(responsibilities.id, responsibility.id));

    await tx
      .delete(responsibilityPermissions)
      .where(
        and(
          eq(responsibilityPermissions.companyId, responsibility.companyId),
          eq(responsibilityPermissions.responsibilityId, responsibility.id),
        ),
      );

    let inserted: ResponsibilityPermissionRow[] = [];
    if (input.permissions.length > 0) {
      inserted = await tx
        .insert(responsibilityPermissions)
        .values(
          input.permissions.map((p) => ({
            companyId: responsibility.companyId,
            responsibilityId: responsibility.id,
            principalType: p.principalType,
            principalId: p.principalId,
            canRead: p.canRead,
            canEdit: p.canEdit,
            canManage: p.canManage,
            createdAt: now,
            updatedAt: now,
          })),
        )
        .returning();
    }

    return {
      accessMode: input.accessMode,
      permissions: inserted.map((r) => ({
        id: r.id,
        companyId: r.companyId,
        responsibilityId: r.responsibilityId,
        principalType: r.principalType,
        principalId: r.principalId,
        canRead: r.canRead,
        canEdit: r.canEdit,
        canManage: r.canManage,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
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

    const [maxPos] = await tx
      .select({
        max: sql<number>`coalesce(max(${responsibilityDatabaseLinks.position}), -1)::int`,
      })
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
        target: [
          responsibilityDatabaseLinks.responsibilityId,
          responsibilityDatabaseLinks.databaseId,
        ],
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
): Promise<boolean> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as DbOrTx;
    const { responsibility } = await assertResponsibilityCoordinationAccessInTx({
      tx,
      responsibilityId,
      actor,
      action: "edit",
    });
    const database = await resolveDatabaseOrThrow(tx, responsibility.companyId, dbRef, {
      includeArchived: true,
    });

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

  const respIds = [
    ...new Set([...directLinks, ...routineLinks].map((r) => r.responsibilityId)),
  ];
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
