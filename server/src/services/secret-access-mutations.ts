import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import {
  agents,
  authUsers,
  companySecretAccessMembers,
  companySecretBindings,
  companySecrets,
  teamMembers,
  teams,
  type Db,
} from "@paperclipai/db";
import {
  ENV_VAR_NAME_RE,
  isForbiddenRuntimeEnvBindingKey,
  looksLikeCredentialToken,
  LOW_TRUST_REVIEW_PRESET,
  withAgentAppearance,
  type CompanySecretUsageBinding,
  type SecretAccessLevel,
  type SecretAccessMember,
  type SecretAccessResponse,
  type SecretAccessSubjectType,
} from "@paperclipai/shared";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import {
  effectiveSecretVisibility,
  isAgentAuthorizedForRestrictedSecret,
  isRestrictedSecret,
  isUserActiveInMembershipContext,
  loadActiveUserMembershipContext,
  type UserSecretAccessEvaluation,
} from "./secret-access.js";
import { resolveCoreTrustPreset } from "./trust-preset-resolver.js";

type DbExecutor = Pick<Db, "select" | "insert" | "update" | "delete">;
type DbReadExecutor = Pick<Db, "select">;
type CompanySecretRow = typeof companySecrets.$inferSelect;
type SecretAccessMemberRow = typeof companySecretAccessMembers.$inferSelect;

export async function validateSecretAccessSubjectsExist(
  db: DbReadExecutor,
  companyId: string,
  entries: ReadonlyArray<{ subjectType: SecretAccessSubjectType; subjectId: string }>,
): Promise<void> {
  const agentIds = [...new Set(entries.filter((e) => e.subjectType === "agent").map((e) => e.subjectId))];
  const teamIds = [...new Set(entries.filter((e) => e.subjectType === "team").map((e) => e.subjectId))];
  const userIds = [...new Set(entries.filter((e) => e.subjectType === "user").map((e) => e.subjectId))];

  for (const id of [...agentIds, ...teamIds]) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      throw unprocessable(`Invalid UUID subjectId: ${id}`);
    }
  }

  const [foundAgents, foundTeams, membershipCtx] = await Promise.all([
    agentIds.length > 0
      ? db
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), inArray(agents.id, agentIds), ne(agents.status, "terminated")))
      : Promise.resolve([]),
    teamIds.length > 0
      ? db
          .select({ id: teams.id })
          .from(teams)
          .where(and(eq(teams.companyId, companyId), inArray(teams.id, teamIds), isNull(teams.archivedAt)))
      : Promise.resolve([]),
    userIds.length > 0
      ? loadActiveUserMembershipContext(db, companyId)
      : Promise.resolve({ hasAnyUserMemberships: false, activeUserIds: new Set<string>() }),
  ]);

  if (foundAgents.length !== agentIds.length) {
    throw notFound("One or more selected agents were not found in this company");
  }
  if (foundTeams.length !== teamIds.length) {
    throw notFound("One or more selected teams were not found or are archived");
  }
  if (membershipCtx.hasAnyUserMemberships) {
    for (const uid of userIds) {
      if (!membershipCtx.activeUserIds.has(uid)) {
        throw notFound("One or more selected users are not active members of this company");
      }
    }
  }
}

export async function seedInitialSecretAccessAndTeamBindings(input: {
  db: DbExecutor;
  companyId: string;
  secret: CompanySecretRow;
  creatorUserId: string | null;
  accessMembers?: ReadonlyArray<{
    subjectType: SecretAccessSubjectType;
    subjectId: string;
    accessLevel?: SecretAccessLevel;
  }>;
  teamBindings?: ReadonlyArray<{ teamId: string; envKey: string }>;
}): Promise<void> {
  const { db, companyId, secret, creatorUserId } = input;
  const normalizedCreator = creatorUserId && creatorUserId !== "board" ? creatorUserId : null;

  const deduped = new Map<
    string,
    { subjectType: SecretAccessSubjectType; subjectId: string; accessLevel: SecretAccessLevel }
  >();
  const putMember = (
    subjectType: SecretAccessSubjectType,
    subjectId: string,
    accessLevel: SecretAccessLevel,
  ) => {
    const effectiveLevel: SecretAccessLevel = subjectType === "agent" ? "use" : accessLevel;
    const key = `${subjectType}:${subjectId}`;
    const existing = deduped.get(key);
    if (!existing || (existing.accessLevel === "use" && effectiveLevel === "manage")) {
      deduped.set(key, { subjectType, subjectId, accessLevel: effectiveLevel });
    }
  };

  if (isRestrictedSecret(secret)) {
    // Keep inherited owner_team_id ownership separate from explicit company_secret_access_members
    // grants so rolling-deploy team transfers on older servers immediately revoke former team access.
    if (normalizedCreator && secret.scope !== "team") {
      putMember("user", normalizedCreator, "manage");
    }
    for (const member of input.accessMembers ?? []) {
      putMember(member.subjectType, member.subjectId, member.accessLevel ?? "use");
    }
  }

  for (const tb of input.teamBindings ?? []) {
    if (isRestrictedSecret(secret) && tb.teamId !== secret.ownerTeamId) {
      const key = `team:${tb.teamId}`;
      if (!deduped.has(key)) {
        putMember("team", tb.teamId, "use");
      }
    }
  }

  const membersToInsert = [...deduped.values()];
  if (membersToInsert.length > 0) {
    await validateSecretAccessSubjectsExist(db, companyId, membersToInsert);
    await db
      .insert(companySecretAccessMembers)
      .values(
        membersToInsert.map((m) => ({
          companyId,
          secretId: secret.id,
          subjectType: m.subjectType,
          subjectId: m.subjectId,
          accessLevel: m.accessLevel,
          createdByUserId: normalizedCreator,
        })),
      )
      .onConflictDoNothing();
  }

  if (input.teamBindings && input.teamBindings.length > 0) {
    if (secret.systemPurpose) {
      throw forbidden("System-owned secrets cannot be bound to agent or environment credentials");
    }
    const dedupedBindings = new Map<string, { teamId: string; configPath: string }>();
    for (const tb of input.teamBindings) {
      const trimmedKey = tb.envKey.trim();
      if (
        !ENV_VAR_NAME_RE.test(trimmedKey) ||
        looksLikeCredentialToken(trimmedKey) ||
        isForbiddenRuntimeEnvBindingKey(trimmedKey)
      ) {
        throw unprocessable(`Reserved or invalid runtime environment variable name cannot be bound: ${tb.envKey}`);
      }
      const configPath = `env.${trimmedKey}`;
      dedupedBindings.set(`${tb.teamId}\0${configPath}`, { teamId: tb.teamId, configPath });
    }
    const bindingsList = [...dedupedBindings.values()];
    const teamIds = [...new Set(bindingsList.map((tb) => tb.teamId))];
    const configPaths = [...new Set(bindingsList.map((tb) => tb.configPath))];
    await validateSecretAccessSubjectsExist(
      db,
      companyId,
      teamIds.map((teamId) => ({ subjectType: "team", subjectId: teamId })),
    );
    const existingRows = await db
      .select({
        id: companySecretBindings.id,
        targetId: companySecretBindings.targetId,
        configPath: companySecretBindings.configPath,
      })
      .from(companySecretBindings)
      .where(
        and(
          eq(companySecretBindings.companyId, companyId),
          eq(companySecretBindings.targetType, "team"),
          inArray(companySecretBindings.targetId, teamIds),
          inArray(companySecretBindings.configPath, configPaths),
        ),
      );
    const existingIdByKey = new Map(existingRows.map((r) => [`${r.targetId}\0${r.configPath}`, r.id]));
    const idsToUpdate: string[] = [];
    const rowsToInsert: Array<typeof companySecretBindings.$inferInsert> = [];
    for (const tb of bindingsList) {
      const existingId = existingIdByKey.get(`${tb.teamId}\0${tb.configPath}`);
      if (existingId) {
        idsToUpdate.push(existingId);
      } else {
        rowsToInsert.push({
          companyId,
          secretId: secret.id,
          targetType: "team",
          targetId: tb.teamId,
          configPath: tb.configPath,
          versionSelector: "latest",
          required: true,
        });
      }
    }
    if (idsToUpdate.length > 0) {
      await db
        .update(companySecretBindings)
        .set({ secretId: secret.id, updatedAt: new Date() })
        .where(inArray(companySecretBindings.id, idsToUpdate));
    }
    if (rowsToInsert.length > 0) {
      await db.insert(companySecretBindings).values(rowsToInsert);
    }
  }
}

export async function ensureAgentGrantedOnRestrictedSecret(
  db: DbExecutor,
  companyId: string,
  secret: CompanySecretRow,
  agentId: string,
  actorUserId?: string | null,
): Promise<void> {
  if (!isRestrictedSecret(secret)) return;
  const alreadyAllowed = await isAgentAuthorizedForRestrictedSecret(db, companyId, secret, agentId);
  if (alreadyAllowed) return;
  await db
    .insert(companySecretAccessMembers)
    .values({
      companyId,
      secretId: secret.id,
      subjectType: "agent",
      subjectId: agentId,
      accessLevel: "use",
      createdByUserId: actorUserId && actorUserId !== "board" ? actorUserId : null,
    })
    .onConflictDoNothing();
}

export async function getHydratedSecretAccess(
  db: DbReadExecutor,
  secret: CompanySecretRow,
  viewerAccess: UserSecretAccessEvaluation,
  teamBindings: CompanySecretUsageBinding[],
  canManageOverride?: boolean,
): Promise<SecretAccessResponse> {
  const rows = await db
    .select()
    .from(companySecretAccessMembers)
    .where(
      and(
        eq(companySecretAccessMembers.companyId, secret.companyId),
        eq(companySecretAccessMembers.secretId, secret.id),
      ),
    );

  const synthesizedRows: Array<{
    id: string;
    companyId: string;
    secretId: string;
    subjectType: SecretAccessSubjectType;
    subjectId: string;
    accessLevel: SecretAccessLevel;
    createdByUserId: string | null;
    createdAt: Date;
    isSynthetic?: boolean;
  }> = rows.map((r) => ({
    ...r,
    subjectType: r.subjectType as SecretAccessSubjectType,
    accessLevel: r.accessLevel as SecretAccessLevel,
  }));

  if (
    secret.privacyOwnerUserId &&
    !synthesizedRows.some((r) => r.subjectType === "user" && r.subjectId === secret.privacyOwnerUserId)
  ) {
    synthesizedRows.unshift({
      id: `owner:${secret.privacyOwnerUserId}`,
      companyId: secret.companyId,
      secretId: secret.id,
      subjectType: "user",
      subjectId: secret.privacyOwnerUserId,
      accessLevel: "manage",
      createdByUserId: secret.createdByUserId,
      createdAt: secret.createdAt,
      isSynthetic: true,
    });
  }
  if (
    secret.ownerTeamId &&
    !synthesizedRows.some((r) => r.subjectType === "team" && r.subjectId === secret.ownerTeamId)
  ) {
    synthesizedRows.unshift({
      id: `owner-team:${secret.ownerTeamId}`,
      companyId: secret.companyId,
      secretId: secret.id,
      subjectType: "team",
      subjectId: secret.ownerTeamId,
      accessLevel: "manage",
      createdByUserId: secret.createdByUserId,
      createdAt: secret.createdAt,
      isSynthetic: true,
    });
  }

  const userIds = [...new Set(synthesizedRows.filter((r) => r.subjectType === "user").map((r) => r.subjectId))];
  const agentIds = [...new Set(synthesizedRows.filter((r) => r.subjectType === "agent").map((r) => r.subjectId))];
  const teamIds = [...new Set(synthesizedRows.filter((r) => r.subjectType === "team").map((r) => r.subjectId))];

  const [userRows, agentRows, teamRows, teamMemberRows] = await Promise.all([
    userIds.length > 0
      ? db
          .select({ id: authUsers.id, name: authUsers.name, email: authUsers.email, image: authUsers.image })
          .from(authUsers)
          .where(inArray(authUsers.id, userIds))
      : Promise.resolve([]),
    agentIds.length > 0
      ? db
          .select({
            id: agents.id,
            name: agents.name,
            title: agents.title,
            role: agents.role,
            icon: agents.icon,
            appearance: agents.appearance,
            visibility: agents.visibility,
          })
          .from(agents)
          .where(and(eq(agents.companyId, secret.companyId), inArray(agents.id, agentIds)))
      : Promise.resolve([]),
    teamIds.length > 0
      ? db
          .select({
            id: teams.id,
            name: teams.name,
            slug: teams.slug,
            icon: teams.icon,
            color: teams.color,
            archivedAt: teams.archivedAt,
          })
          .from(teams)
          .where(and(eq(teams.companyId, secret.companyId), inArray(teams.id, teamIds)))
      : Promise.resolve([]),
    teamIds.length > 0
      ? db
          .select({
            teamId: teamMembers.teamId,
            subjectType: teamMembers.subjectType,
            subjectId: teamMembers.subjectId,
          })
          .from(teamMembers)
          .where(and(eq(teamMembers.companyId, secret.companyId), inArray(teamMembers.teamId, teamIds)))
      : Promise.resolve([]),
  ]);

  const teamAgentIds = [
    ...new Set(teamMemberRows.filter((tm) => tm.subjectType === "agent").map((tm) => tm.subjectId)),
  ];
  const teamAgentPerms =
    teamAgentIds.length > 0
      ? await db
          .select({ id: agents.id, permissions: agents.permissions })
          .from(agents)
          .where(and(eq(agents.companyId, secret.companyId), inArray(agents.id, teamAgentIds)))
      : [];
  const lowTrustTeamAgentIds = new Set(
    teamAgentPerms
      .filter((a) => {
        const tp = resolveCoreTrustPreset({
          companyId: secret.companyId,
          agent: { companyId: secret.companyId, permissions: a.permissions },
        });
        return tp.kind === "low_trust_review" || tp.sourcePresets.agent === LOW_TRUST_REVIEW_PRESET;
      })
      .map((a) => a.id),
  );

  const memberCountByTeam = new Map<string, number>();
  const lowTrustByTeam = new Map<string, boolean>();
  for (const tm of teamMemberRows) {
    memberCountByTeam.set(tm.teamId, (memberCountByTeam.get(tm.teamId) ?? 0) + 1);
    if (tm.subjectType === "agent" && lowTrustTeamAgentIds.has(tm.subjectId)) {
      lowTrustByTeam.set(tm.teamId, true);
    }
  }

  const userById = new Map(userRows.map((u) => [u.id, u]));
  const agentById = new Map(agentRows.map((a) => [a.id, withAgentAppearance(a)]));
  const teamById = new Map(teamRows.map((t) => [t.id, t]));

  const members: SecretAccessMember[] = synthesizedRows.map((row) => {
    if (row.subjectType === "user") {
      const u = userById.get(row.subjectId);
      return {
        id: row.id,
        companyId: row.companyId,
        secretId: row.secretId,
        subjectType: "user",
        subjectId: row.subjectId,
        accessLevel: row.accessLevel,
        createdByUserId: row.createdByUserId,
        createdAt: row.createdAt,
        displayName: u?.name ?? row.subjectId,
        subtitle: u?.email ?? null,
        avatarUrl: u?.image ?? null,
        isOwner: secret.privacyOwnerUserId === row.subjectId,
      };
    }
    if (row.subjectType === "agent") {
      const a = agentById.get(row.subjectId);
      return {
        id: row.id,
        companyId: row.companyId,
        secretId: row.secretId,
        subjectType: "agent",
        subjectId: row.subjectId,
        accessLevel: "use",
        createdByUserId: row.createdByUserId,
        createdAt: row.createdAt,
        displayName: a?.name ?? row.subjectId,
        subtitle: a?.title ?? a?.role ?? "Agent",
        avatarUrl: a?.avatarUrl ?? null,
        appearance: a?.appearance ?? null,
        icon: a?.icon ?? null,
        isSharedAgent: a ? a.visibility !== "private" : false,
      };
    }
    const t = teamById.get(row.subjectId);
    return {
      id: row.id,
      companyId: row.companyId,
      secretId: row.secretId,
      subjectType: "team",
      subjectId: row.subjectId,
      accessLevel: row.accessLevel,
      createdByUserId: row.createdByUserId,
      createdAt: row.createdAt,
      displayName: t?.name ?? row.subjectId,
      subtitle: t?.archivedAt ? "Archived team" : `@${t?.slug ?? "team"}`,
      icon: t?.icon ?? null,
      color: t?.color ?? null,
      memberCount: memberCountByTeam.get(row.subjectId) ?? 0,
      isLowTrustPod: lowTrustByTeam.get(row.subjectId) ?? false,
      isOwner: secret.ownerTeamId === row.subjectId,
    };
  });

  return {
    secretId: secret.id,
    companyId: secret.companyId,
    visibility: effectiveSecretVisibility(secret),
    privacyOwnerUserId: secret.privacyOwnerUserId ?? null,
    ownerTeamId: secret.ownerTeamId ?? null,
    canManage: canManageOverride ?? viewerAccess.accessLevel === "manage",
    isOrphaned: viewerAccess.isOrphaned,
    members,
    teamBindings: teamBindings.filter((b) => b.targetType === "team"),
  };
}

type TransactionalDbExecutor = DbExecutor & {
  transaction?: Db["transaction"];
};

async function runWithLockedSecret<T>(
  db: TransactionalDbExecutor,
  secret: CompanySecretRow,
  fn: (tx: DbExecutor, lockedSecret: CompanySecretRow) => Promise<T>,
): Promise<T> {
  const execute = async (tx: DbExecutor) => {
    const query = tx
      .select()
      .from(companySecrets)
      .where(and(eq(companySecrets.id, secret.id), eq(companySecrets.companyId, secret.companyId)));
    const rows = typeof (query as { for?: unknown }).for === "function"
      ? await query.for("update")
      : await query;
    const locked = rows[0] ?? null;
    if (!locked || locked.status === "deleted") {
      throw notFound("Secret not found");
    }
    return fn(tx, locked);
  };
  if (typeof db.transaction === "function") {
    return db.transaction(async (tx) => execute(tx));
  }
  return execute(db);
}

export async function upsertSecretAccessMember(input: {
  db: TransactionalDbExecutor;
  secret: CompanySecretRow;
  subjectType: SecretAccessSubjectType;
  subjectId: string;
  accessLevel: SecretAccessLevel;
  actorUserId: string | null;
  assertNoDuplicateOnRestrict?: (
    tx: DbExecutor,
    candidate: {
      companyId: string;
      ownerTeamId: string | null;
      privacyOwnerUserId: string | null;
      name: string;
      key: string;
      excludeSecretId: string;
    },
  ) => Promise<void>;
}): Promise<SecretAccessMemberRow> {
  const { db, secret, subjectType, subjectId } = input;
  const effectiveLevel: SecretAccessLevel = subjectType === "agent" ? "use" : input.accessLevel;
  const normalizedActor = input.actorUserId && input.actorUserId !== "board" ? input.actorUserId : null;
  await validateSecretAccessSubjectsExist(db, secret.companyId, [{ subjectType, subjectId }]);

  return runWithLockedSecret(db, secret, async (tx, lockedSecret) => {
    let activeSecret = lockedSecret;
    if (!isRestrictedSecret(lockedSecret)) {
      const nextScope = lockedSecret.scope === "team" ? "team" : "restricted";
      const fallbackOwner =
        lockedSecret.privacyOwnerUserId ??
        normalizedActor ??
        (lockedSecret.createdByUserId && lockedSecret.createdByUserId !== "board" ? lockedSecret.createdByUserId : null);
      const nextPrivacyOwnerUserId = !lockedSecret.ownerTeamId ? fallbackOwner : null;
      if (input.assertNoDuplicateOnRestrict) {
        await input.assertNoDuplicateOnRestrict(tx, {
          companyId: lockedSecret.companyId,
          ownerTeamId: lockedSecret.ownerTeamId ?? null,
          privacyOwnerUserId: nextPrivacyOwnerUserId,
          name: lockedSecret.name,
          key: lockedSecret.key,
          excludeSecretId: lockedSecret.id,
        });
      }
      const [restrictedRow] = await tx
        .update(companySecrets)
        .set({
          scope: nextScope,
          visibility: "private",
          privacyOwnerUserId: nextPrivacyOwnerUserId,
          updatedAt: new Date(),
        })
        .where(eq(companySecrets.id, lockedSecret.id))
        .returning();
      if (!restrictedRow) throw notFound("Secret not found");
      activeSecret = restrictedRow;
      await seedInitialSecretAccessAndTeamBindings({
        db: tx,
        companyId: activeSecret.companyId,
        secret: activeSecret,
        creatorUserId: normalizedActor ?? nextPrivacyOwnerUserId,
      });
    }

    const [existing] = await tx
      .select()
      .from(companySecretAccessMembers)
      .where(
        and(
          eq(companySecretAccessMembers.secretId, activeSecret.id),
          eq(companySecretAccessMembers.subjectType, subjectType),
          eq(companySecretAccessMembers.subjectId, subjectId),
        ),
      )
      .limit(1);

    if (existing) {
      if (existing.accessLevel === "manage" && effectiveLevel !== "manage") {
        let nextPrivacyOwnerUserId = activeSecret.privacyOwnerUserId;
        if (existing.subjectType === "user" && existing.subjectId === activeSecret.privacyOwnerUserId) {
          throw conflict("The secret owner must retain manage access");
        }
        await assertRemainingHumanManagerAfterChange(
          tx,
          { ...activeSecret, privacyOwnerUserId: nextPrivacyOwnerUserId },
          { downgradeMemberId: existing.id },
        );
      }
      const [updated] = await tx
        .update(companySecretAccessMembers)
        .set({ accessLevel: effectiveLevel })
        .where(eq(companySecretAccessMembers.id, existing.id))
        .returning();
      return updated!;
    }

    const [inserted] = await tx
      .insert(companySecretAccessMembers)
      .values({
        companyId: activeSecret.companyId,
        secretId: activeSecret.id,
        subjectType,
        subjectId,
        accessLevel: effectiveLevel,
        createdByUserId: normalizedActor,
      })
      .returning();
    return inserted!;
  });
}

export async function updateSecretAccessMemberLevel(input: {
  db: TransactionalDbExecutor;
  secret: CompanySecretRow;
  memberId: string;
  accessLevel: SecretAccessLevel;
  authorizeTeamGrant?: (teamId: string) => Promise<void>;
}): Promise<SecretAccessMemberRow> {
  const { db, secret, memberId, accessLevel } = input;
  if (memberId.startsWith("owner:") || memberId.startsWith("owner-team:")) {
    throw conflict("The primary secret owner must retain manage access");
  }
  return runWithLockedSecret(db, secret, async (tx, lockedSecret) => {
    const [existing] = await tx
      .select()
      .from(companySecretAccessMembers)
      .where(
        and(
          eq(companySecretAccessMembers.id, memberId),
          eq(companySecretAccessMembers.companyId, lockedSecret.companyId),
          eq(companySecretAccessMembers.secretId, lockedSecret.id),
        ),
      )
      .limit(1);
    if (!existing) throw notFound("Secret access member not found");
    if (existing.subjectType === "agent" && accessLevel !== "use") {
      throw unprocessable("Agents can only have 'use' access on secrets");
    }
    if (existing.subjectType === "team" && input.authorizeTeamGrant) {
      await input.authorizeTeamGrant(existing.subjectId);
    }
    if (existing.subjectType === "user" && existing.subjectId === lockedSecret.privacyOwnerUserId && accessLevel !== "manage") {
      throw conflict("The secret owner must retain manage access");
    }
    if (existing.accessLevel === "manage" && accessLevel !== "manage") {
      await assertRemainingHumanManagerAfterChange(tx, lockedSecret, { downgradeMemberId: existing.id });
    }
    const [updated] = await tx
      .update(companySecretAccessMembers)
      .set({ accessLevel })
      .where(eq(companySecretAccessMembers.id, existing.id))
      .returning();
    return updated!;
  });
}

export async function removeSecretAccessMember(input: {
  db: TransactionalDbExecutor;
  secret: CompanySecretRow;
  memberId: string;
}): Promise<SecretAccessMemberRow> {
  const { db, secret, memberId } = input;
  if (memberId.startsWith("owner:") || memberId.startsWith("owner-team:")) {
    throw conflict("The primary secret owner cannot be removed from a restricted secret");
  }
  return runWithLockedSecret(db, secret, async (tx, lockedSecret) => {
    const [existing] = await tx
      .select()
      .from(companySecretAccessMembers)
      .where(
        and(
          eq(companySecretAccessMembers.id, memberId),
          eq(companySecretAccessMembers.companyId, lockedSecret.companyId),
          eq(companySecretAccessMembers.secretId, lockedSecret.id),
        ),
      )
      .limit(1);
    if (!existing) throw notFound("Secret access member not found");

    let nextPrivacyOwnerUserId = lockedSecret.privacyOwnerUserId;
    if (existing.subjectType === "user" && existing.subjectId === lockedSecret.privacyOwnerUserId) {
      nextPrivacyOwnerUserId = null;
    }

    await assertRemainingHumanManagerAfterChange(tx, { ...lockedSecret, privacyOwnerUserId: nextPrivacyOwnerUserId }, {
      removeMemberId: existing.id,
    });

    if (nextPrivacyOwnerUserId !== lockedSecret.privacyOwnerUserId) {
      await tx
        .update(companySecrets)
        .set({ privacyOwnerUserId: null, updatedAt: new Date() })
        .where(eq(companySecrets.id, lockedSecret.id));
    }

    const [deleted] = await tx
      .delete(companySecretAccessMembers)
      .where(eq(companySecretAccessMembers.id, existing.id))
      .returning();

    if (existing.subjectType === "team" && existing.subjectId !== lockedSecret.ownerTeamId) {
      await tx
        .delete(companySecretBindings)
        .where(
          and(
            eq(companySecretBindings.companyId, lockedSecret.companyId),
            eq(companySecretBindings.secretId, lockedSecret.id),
            eq(companySecretBindings.targetType, "team"),
            eq(companySecretBindings.targetId, existing.subjectId),
          ),
        );
    }

    return deleted!;
  });
}

export async function syncRestrictedSecretAclOnMetadataUpdate(input: {
  tx: DbExecutor;
  previousSecret: CompanySecretRow;
  updatedSecret: CompanySecretRow;
  previousVisibility: "open" | "private";
  nextVisibility: "open" | "private";
  actorUserId: string | null;
}): Promise<void> {
  const { tx, previousSecret, updatedSecret, previousVisibility, nextVisibility, actorUserId } = input;
  if (previousVisibility === "private" && nextVisibility === "open") {
    await tx
      .delete(companySecretAccessMembers)
      .where(
        and(
          eq(companySecretAccessMembers.companyId, updatedSecret.companyId),
          eq(companySecretAccessMembers.secretId, updatedSecret.id),
        ),
      );
    await tx
      .delete(companySecretBindings)
      .where(
        and(
          eq(companySecretBindings.companyId, updatedSecret.companyId),
          eq(companySecretBindings.secretId, updatedSecret.id),
          eq(companySecretBindings.targetType, "team"),
        ),
      );
    return;
  }

  if (previousVisibility === "open" && nextVisibility === "private") {
    await seedInitialSecretAccessAndTeamBindings({
      db: tx,
      companyId: updatedSecret.companyId,
      secret: updatedSecret,
      creatorUserId: actorUserId ?? updatedSecret.privacyOwnerUserId,
    });
    return;
  }

  if (previousVisibility === "private" && nextVisibility === "private") {
    const prevTeamId = previousSecret.ownerTeamId ?? null;
    const nextTeamId = updatedSecret.ownerTeamId ?? null;
    if (prevTeamId && prevTeamId !== nextTeamId) {
      await tx
        .delete(companySecretAccessMembers)
        .where(
          and(
            eq(companySecretAccessMembers.companyId, updatedSecret.companyId),
            eq(companySecretAccessMembers.secretId, updatedSecret.id),
            eq(companySecretAccessMembers.subjectType, "team"),
            eq(companySecretAccessMembers.subjectId, prevTeamId),
          ),
        );
      await tx
        .delete(companySecretBindings)
        .where(
          and(
            eq(companySecretBindings.companyId, updatedSecret.companyId),
            eq(companySecretBindings.secretId, updatedSecret.id),
            eq(companySecretBindings.targetType, "team"),
            eq(companySecretBindings.targetId, prevTeamId),
          ),
        );
    }
    if (prevTeamId !== nextTeamId || previousSecret.privacyOwnerUserId !== updatedSecret.privacyOwnerUserId) {
      await assertRemainingHumanManagerAfterChange(tx, updatedSecret, {});
    }
  }
}

export async function assertRemainingHumanManagerAfterChange(
  db: DbReadExecutor,
  secret: CompanySecretRow,
  change: { removeMemberId?: string; downgradeMemberId?: string },
): Promise<void> {
  if (!isRestrictedSecret(secret)) return;
  const [rows, membershipCtx] = await Promise.all([
    db
      .select()
      .from(companySecretAccessMembers)
      .where(
        and(
          eq(companySecretAccessMembers.companyId, secret.companyId),
          eq(companySecretAccessMembers.secretId, secret.id),
        ),
      ),
    loadActiveUserMembershipContext(db, secret.companyId),
  ]);

  const effectiveRows = rows
    .filter((r) => r.id !== change.removeMemberId)
    .map((r) => (r.id === change.downgradeMemberId ? { ...r, accessLevel: "use" } : r));

  if (secret.privacyOwnerUserId && isUserActiveInMembershipContext(secret.privacyOwnerUserId, membershipCtx)) {
    return;
  }
  for (const r of effectiveRows) {
    if (r.subjectType === "user" && r.accessLevel === "manage" && isUserActiveInMembershipContext(r.subjectId, membershipCtx)) {
      return;
    }
  }

  const manageTeamIds = new Set<string>();
  if (secret.ownerTeamId) manageTeamIds.add(secret.ownerTeamId);
  for (const r of effectiveRows) {
    if (r.subjectType === "team" && r.accessLevel === "manage") {
      manageTeamIds.add(r.subjectId);
    }
  }

  if (manageTeamIds.size > 0) {
    const [activeTeams, tmRows] = await Promise.all([
      db
        .select({ id: teams.id })
        .from(teams)
        .where(and(eq(teams.companyId, secret.companyId), inArray(teams.id, [...manageTeamIds]), isNull(teams.archivedAt))),
      db
        .select({ teamId: teamMembers.teamId, subjectId: teamMembers.subjectId, role: teamMembers.role })
        .from(teamMembers)
        .where(
          and(
            eq(teamMembers.companyId, secret.companyId),
            inArray(teamMembers.teamId, [...manageTeamIds]),
            eq(teamMembers.subjectType, "user"),
          ),
        ),
    ]);
    const activeSet = new Set(activeTeams.map((t) => t.id));
    for (const tm of tmRows) {
      if (!activeSet.has(tm.teamId)) continue;
      const teamHasFullManage = effectiveRows.some(
        (r) => r.subjectType === "team" && r.subjectId === tm.teamId && r.accessLevel === "manage",
      );
      if ((teamHasFullManage || secret.scope === "team" || tm.role === "lead") && isUserActiveInMembershipContext(tm.subjectId, membershipCtx)) {
        return;
      }
    }
  }

  throw conflict("Restricted secrets must retain at least one active manager (person or team)");
}
