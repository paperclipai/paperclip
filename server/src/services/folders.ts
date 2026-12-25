import { and, asc, eq, isNull, max, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companySkills, folders, routines, teams } from "@paperclipai/db";
import type {
  CreateFolder,
  Folder,
  FolderKind,
  FolderListResult,
  MoveFolder,
  MoveFolderItem,
  UpdateFolder,
} from "@paperclipai/shared";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import type { AuthorizationActor } from "./authorization.js";
import { getActorTeamIds } from "./authorization-read-scope.js";
import { authorizeAndAuditTeamBreakGlass } from "./team-break-glass.js";
import { teamService } from "./teams.js";

const MAX_FOLDER_DEPTH = 4;
const MAX_ANCESTOR_WALK_DEPTH = 64;
const RESERVED_ROOT_SLUGS = new Set(["bundled", "my", "projects"]);
const RESERVED_CHILD_ROOT_SYSTEM_KEYS = new Set(["my", "projects"]);

type FolderRow = typeof folders.$inferSelect;

function isPostgresError(error: unknown, code: string) {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function normalizeName(name: string) {
  return name.trim();
}

function normalizeColor(color: string | null | undefined) {
  if (color === undefined) return undefined;
  const trimmed = color?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizeFolderSlug(value: string) {
  const slug = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-+/g, "-");
  return slug || "folder";
}

function buildFolderViews(rows: FolderRow[]) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const views = new Map<string, Folder>();
  const visiting = new Set<string>();

  function resolve(row: FolderRow): Folder {
    const existing = views.get(row.id);
    if (existing) return existing;
    if (visiting.has(row.id)) throw unprocessable("Folder hierarchy contains a cycle");
    visiting.add(row.id);
    const parent = row.parentId ? byId.get(row.parentId) : null;
    if (row.parentId && !parent) throw unprocessable("Folder hierarchy contains an invalid parent");
    const parentView = parent ? resolve(parent) : null;
    const view: Folder = {
      ...row,
      parentId: row.parentId ?? null,
      systemKey: row.systemKey ?? null,
      color: row.color ?? null,
      visibility: (row.visibility === "private" ? "private" : "open"),
      ownerTeamId: row.ownerTeamId ?? null,
      path: parentView ? `${parentView.path}/${row.slug}` : row.slug,
      depth: (parentView?.depth ?? 0) + 1,
    };
    visiting.delete(row.id);
    views.set(row.id, view);
    return view;
  }

  for (const row of rows) resolve(row);
  return views;
}

export function folderService(db: Db, mutationLockHeld = false) {
  async function withCompanyFolderLock<T>(companyId: string, operation: (lockedDb: Db) => Promise<T>) {
    if (mutationLockHeld) return operation(db);
    return db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`paperclip:folders:${companyId}`}, 0))`);
      return operation(tx as unknown as Db);
    });
  }

  async function getRows(companyId: string, kind: FolderKind) {
    return db
      .select()
      .from(folders)
      .where(and(eq(folders.companyId, companyId), eq(folders.kind, kind)))
      .orderBy(asc(folders.position), asc(folders.name), asc(folders.id));
  }

  async function getFolderRow(companyId: string, folderId: string) {
    return db
      .select()
      .from(folders)
      .where(and(eq(folders.companyId, companyId), eq(folders.id, folderId)))
      .then((rows) => rows[0] ?? null);
  }

  async function getFolder(companyId: string, folderId: string) {
    const row = await getFolderRow(companyId, folderId);
    if (!row) return null;
    const views = buildFolderViews(await getRows(companyId, row.kind));
    return views.get(row.id) ?? null;
  }

  async function assertNoSlugConflict(
    companyId: string,
    kind: FolderKind,
    parentId: string | null,
    slug: string,
    excludeFolderId?: string,
  ) {
    const existing = await db
      .select({ id: folders.id })
      .from(folders)
      .where(and(
        eq(folders.companyId, companyId),
        eq(folders.kind, kind),
        parentId === null ? sql`${folders.parentId} is null` : eq(folders.parentId, parentId),
        eq(folders.slug, slug),
      ))
      .then((rows) => rows[0] ?? null);
    if (existing && existing.id !== excludeFolderId) {
      throw conflict("Folder slug already exists under this parent");
    }
  }

  async function nextPosition(companyId: string, kind: FolderKind, parentId: string | null) {
    const row = await db
      .select({ value: max(folders.position) })
      .from(folders)
      .where(and(
        eq(folders.companyId, companyId),
        eq(folders.kind, kind),
        parentId === null ? sql`${folders.parentId} is null` : eq(folders.parentId, parentId),
      ))
      .then((rows) => rows[0] ?? null);
    return Number(row?.value ?? -1) + 1;
  }

  async function routineCounts(companyId: string) {
    return db
      .select({ folderId: routines.folderId, count: sql<number>`count(*)::int` })
      .from(routines)
      .where(eq(routines.companyId, companyId))
      .groupBy(routines.folderId);
  }

  async function skillCounts(companyId: string) {
    return db
      .select({ folderId: companySkills.folderId, count: sql<number>`count(*)::int` })
      .from(companySkills)
      .where(eq(companySkills.companyId, companyId))
      .groupBy(companySkills.folderId);
  }

  function descendantIdsFromViews(views: Folder[], folderId: string, includeSubtree: boolean): Set<string> {
    const target = views.find((folder) => folder.id === folderId);
    if (!target || target.kind !== "skill") throw notFound("Skill folder not found");
    if (!includeSubtree) return new Set([folderId]);
    const children = new Map<string, string[]>();
    for (const folder of views) {
      if (!folder.parentId) continue;
      const list = children.get(folder.parentId);
      if (list) list.push(folder.id);
      else children.set(folder.parentId, [folder.id]);
    }
    const result = new Set([folderId]);
    const queue = [folderId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const childId of children.get(current) ?? []) {
        if (result.has(childId)) throw unprocessable("Folder hierarchy contains a cycle");
        result.add(childId);
        queue.push(childId);
      }
    }
    return result;
  }

  async function listViews(companyId: string, kind: FolderKind): Promise<Folder[]> {
    const folderRows = await getRows(companyId, kind);
    const views = buildFolderViews(folderRows);
    return folderRows.map((row) => views.get(row.id)!);
  }

  async function canActorReadFolder(
    companyId: string,
    folder: Pick<Folder, "id" | "visibility" | "ownerTeamId">,
    actor?: AuthorizationActor,
    opts?: { breakGlass?: boolean },
  ): Promise<boolean> {
    if (!actor || folder.visibility !== "private") return true;
    if (
      actor.type === "board" &&
      (actor.source === "local_implicit" ||
        (!actor.ignoreInstanceAdmin && Boolean(actor.isInstanceAdmin)))
    ) {
      return true;
    }
    if (folder.ownerTeamId) {
      if (actor.type === "agent" && actor.agentId) {
        const agentTeams = await getActorTeamIds(db, companyId, "agent", actor.agentId);
        if (agentTeams.includes(folder.ownerTeamId)) {
          const responsibleUserIds = [
            ...new Set(
              [actor.onBehalfOfUserId, actor.authorizingUserId].filter(
                (id): id is string => Boolean(id),
              ),
            ),
          ];
          if (responsibleUserIds.length === 0) return true;
          const respTeamLists = await Promise.all(
            responsibleUserIds.map((uid) => getActorTeamIds(db, companyId, "user", uid)),
          );
          if (respTeamLists.every((list) => list.includes(folder.ownerTeamId!))) {
            return true;
          }
        }
      } else if (actor.type === "board" && actor.userId) {
        const userTeams = await getActorTeamIds(db, companyId, "user", actor.userId);
        if (userTeams.includes(folder.ownerTeamId)) return true;
      }
    }
    if (opts?.breakGlass === true) {
      await authorizeAndAuditTeamBreakGlass(db, {
        companyId,
        teamId: folder.ownerTeamId ?? null,
        actor,
        resourceType: "folder",
        resourceId: folder.id,
      });
      return true;
    }
    return false;
  }

  async function getById(
    companyId: string,
    folderId: string,
    actor?: AuthorizationActor,
    opts?: { breakGlass?: boolean },
  ): Promise<Folder | null> {
    const folder = await getFolder(companyId, folderId);
    if (!folder) return null;
    if (!actor) return folder;
    if (!(await canActorReadFolder(companyId, folder, actor, opts))) return null;
    if (folder.parentId) {
      const folderRows = await getRows(companyId, folder.kind);
      const views = buildFolderViews(folderRows);
      const visited = new Set<string>([folder.id]);
      let ancestorId: string | null = folder.parentId;
      while (ancestorId && !visited.has(ancestorId)) {
        visited.add(ancestorId);
        const ancestor = views.get(ancestorId);
        if (!ancestor) break;
        if (!(await canActorReadFolder(companyId, ancestor, actor, opts))) return null;
        ancestorId = ancestor.parentId;
      }
    }
    return folder;
  }

  async function list(
    companyId: string,
    kind: FolderKind,
    actor?: AuthorizationActor,
    opts?: { breakGlass?: boolean },
  ): Promise<FolderListResult> {
    const [folderRows, countRows] = await Promise.all([
      getRows(companyId, kind),
      kind === "routine" ? routineCounts(companyId) : skillCounts(companyId),
    ]);
    const views = buildFolderViews(folderRows);
    const countsByFolderId = new Map<string | null, number>();
    for (const row of countRows) countsByFolderId.set(row.folderId ?? null, Number(row.count ?? 0));
    const readableCache = new Map<string, boolean>();
    const isFolderChainReadable = async (folderId: string): Promise<boolean> => {
      if (!actor) return true;
      const visited = new Set<string>();
      let currentId: string | null = folderId;
      while (currentId && !visited.has(currentId)) {
        visited.add(currentId);
        const cached = readableCache.get(currentId);
        if (cached !== undefined) {
          if (!cached) return false;
          const curView = views.get(currentId);
          currentId = curView?.parentId ?? null;
          continue;
        }
        const curView = views.get(currentId);
        if (!curView) break;
        const allowed = await canActorReadFolder(companyId, curView, actor, opts);
        readableCache.set(currentId, allowed);
        if (!allowed) return false;
        currentId = curView.parentId;
      }
      return true;
    };
    const visibleFolders: Array<Folder & { itemCount: number }> = [];
    for (const row of folderRows) {
      const view = views.get(row.id)!;
      if (actor && !(await isFolderChainReadable(row.id))) continue;
      visibleFolders.push({
        ...view,
        itemCount: countsByFolderId.get(row.id) ?? 0,
      });
    }
    return {
      kind,
      folders: visibleFolders,
      allCount: Array.from(countsByFolderId.values()).reduce((sum, count) => sum + count, 0),
      unfiledCount: countsByFolderId.get(null) ?? 0,
    };
  }

  function isReservedRootSlug(kind: FolderKind, parentId: string | null, slug: string) {
    return kind === "skill" && parentId === null && RESERVED_ROOT_SLUGS.has(slug);
  }

  async function isBundledFolder(companyId: string, folderId: string) {
    const [row] = await db.execute<{ isBundled: boolean }>(sql`
      with recursive ancestors(id, parent_id, system_key, visited, depth) as (
        select
          f.id,
          f.parent_id,
          f.system_key,
          array[f.id] as visited,
          1 as depth
        from ${folders} f
        where f.company_id = ${companyId}
          and f.id = ${folderId}
        union all
        select
          p.id,
          p.parent_id,
          p.system_key,
          a.visited || p.id,
          a.depth + 1
        from ancestors a
        join ${folders} p
          on p.id = a.parent_id
          and p.company_id = ${companyId}
        where a.parent_id is not null
          and a.system_key is distinct from 'bundled'
          and a.depth < ${MAX_ANCESTOR_WALK_DEPTH}
          and not (p.id = any(a.visited))
      )
      select exists (
        select 1
        from ancestors
        where system_key = 'bundled'
      ) as "isBundled"
    `);
    return Boolean(row?.isBundled);
  }

  async function isFolderInBundledTree(companyId: string, folder: Folder) {
    if (folder.systemKey === "bundled") return true;
    if (!folder.parentId) return false;
    return isBundledFolder(companyId, folder.parentId);
  }

  async function assertMutableFolder(companyId: string, folder: Folder) {
    if (folder.systemKey || await isFolderInBundledTree(companyId, folder)) {
      throw forbidden("System-managed folders cannot be changed");
    }
  }

  async function validateParent(companyId: string, kind: FolderKind, parentId: string | null) {
    if (!parentId) return null;
    const parent = await getFolder(companyId, parentId);
    if (!parent || parent.kind !== kind) throw notFound("Parent folder not found");
    if (await isFolderInBundledTree(companyId, parent)) throw forbidden("Bundled folders are read-only");
    if (
      parent.kind === "skill"
      && parent.parentId === null
      && (RESERVED_CHILD_ROOT_SYSTEM_KEYS.has(parent.systemKey ?? "") || RESERVED_CHILD_ROOT_SYSTEM_KEYS.has(parent.slug))
    ) {
      throw forbidden("Reserved skill folders are system-managed");
    }
    return parent;
  }

  async function create(companyId: string, input: CreateFolder, actor?: AuthorizationActor): Promise<Folder> {
    if (!mutationLockHeld) {
      return withCompanyFolderLock(companyId, (lockedDb) => folderService(lockedDb, true).create(companyId, input, actor));
    }
    const parentId = input.parentId ?? null;
    const parent = await validateParent(companyId, input.kind, parentId);
    if (parent && actor && !(await canActorReadFolder(companyId, parent, actor))) {
      throw notFound("Parent folder not found");
    }
    if ((parent?.depth ?? 0) + 1 > MAX_FOLDER_DEPTH) {
      throw unprocessable(`Folder depth cannot exceed ${MAX_FOLDER_DEPTH}`);
    }
    const name = normalizeName(input.name);
    const slug = input.slug ?? normalizeFolderSlug(name);
    if (isReservedRootSlug(input.kind, parentId, slug)) {
      throw forbidden("Reserved skill folders are system-managed");
    }
    await assertNoSlugConflict(companyId, input.kind, parentId, slug);
    const position = input.position ?? await nextPosition(companyId, input.kind, parentId);
    const hasPrivateParent = parent?.visibility === "private";
    if (hasPrivateParent && input.visibility === "open") {
      throw forbidden("Cannot create an open folder under a private folder");
    }
    const ownerTeamId = input.ownerTeamId ?? (hasPrivateParent ? parent?.ownerTeamId ?? null : null);
    let visibility: "open" | "private" | undefined =
      hasPrivateParent ? "private" : input.visibility;
    if (ownerTeamId) {
      const [ownerTeam] = await db
        .select({ id: teams.id, defaultResourceVisibility: teams.defaultResourceVisibility })
        .from(teams)
        .where(
          and(
            eq(teams.companyId, companyId),
            eq(teams.id, ownerTeamId),
            isNull(teams.archivedAt),
          ),
        )
        .limit(1);
      if (!ownerTeam) {
        throw unprocessable("Owner team must be an active team in this company");
      }
      if (actor) {
        await teamService(db).assertTeamGrantAllowed({
          companyId,
          teamId: ownerTeamId,
          actor,
          target: { resourceType: "folder" },
        });
      }
      if (visibility === undefined) {
        visibility = ownerTeam.defaultResourceVisibility === "team_private" ? "private" : "open";
      }
    }
    const resolvedVisibility = visibility ?? "open";
    if (resolvedVisibility === "private" && !ownerTeamId) {
      throw unprocessable("Private folders require an ownerTeamId");
    }
    let row: FolderRow;
    try {
      row = await db
        .insert(folders)
        .values({
          companyId,
          kind: input.kind,
          parentId,
          name,
          slug,
          color: normalizeColor(input.color) ?? null,
          visibility: resolvedVisibility,
          ownerTeamId,
          position,
        })
        .returning()
        .then((rows) => rows[0]!);
    } catch (error) {
      if (isPostgresError(error, "23505")) throw conflict("Folder slug already exists under this parent");
      throw error;
    }
    return (await getFolder(companyId, row.id))!;
  }

  async function update(
    companyId: string,
    folderId: string,
    patch: UpdateFolder,
    actor?: AuthorizationActor,
  ): Promise<Folder | null> {
    if (!mutationLockHeld) {
      return withCompanyFolderLock(companyId, (lockedDb) =>
        folderService(lockedDb, true).update(companyId, folderId, patch, actor),
      );
    }
    const existing = await getFolder(companyId, folderId);
    if (!existing) return null;
    if (actor && !(await canActorReadFolder(companyId, existing, actor))) return null;
    await assertMutableFolder(companyId, existing);
    const name = patch.name === undefined ? existing.name : normalizeName(patch.name);
    const slug = patch.slug ?? (patch.name === undefined ? existing.slug : normalizeFolderSlug(name));
    if (isReservedRootSlug(existing.kind, existing.parentId, slug)) {
      throw forbidden("Reserved skill folders are system-managed");
    }
    await assertNoSlugConflict(companyId, existing.kind, existing.parentId, slug, existing.id);
    if (patch.ownerTeamId !== undefined && patch.ownerTeamId !== null) {
      const [ownerTeam] = await db
        .select({ id: teams.id })
        .from(teams)
        .where(
          and(
            eq(teams.companyId, companyId),
            eq(teams.id, patch.ownerTeamId),
            isNull(teams.archivedAt),
          ),
        )
        .limit(1);
      if (!ownerTeam) {
        throw unprocessable("Owner team must be an active team in this company");
      }
    }
    const nextVisibility = patch.visibility ?? existing.visibility;
    const nextOwnerTeamId = patch.ownerTeamId === undefined ? existing.ownerTeamId : patch.ownerTeamId;
    if (nextVisibility === "open" && existing.parentId) {
      const parent = await getFolder(companyId, existing.parentId);
      if (parent?.visibility === "private") {
        throw forbidden("Cannot expose an open folder under a private folder");
      }
    }
    if (nextVisibility === "private" && !nextOwnerTeamId) {
      throw unprocessable("Private folders require an ownerTeamId");
    }
    if (
      actor &&
      (nextVisibility !== existing.visibility || nextOwnerTeamId !== existing.ownerTeamId)
    ) {
      const affectedTeamIds = [
        ...new Set(
          [existing.ownerTeamId, nextOwnerTeamId].filter((id): id is string => Boolean(id)),
        ),
      ];
      if (affectedTeamIds.length > 0) {
        await teamService(db).assertTeamGrantsAllowed({
          companyId,
          teamIds: affectedTeamIds,
          actor,
          target: { resourceType: "folder", folderId },
        });
      }
    }
    try {
      await db
        .update(folders)
        .set({
          name,
          slug,
          color: patch.color === undefined ? existing.color : normalizeColor(patch.color),
          ...(patch.visibility !== undefined ? { visibility: patch.visibility } : {}),
          ...(patch.ownerTeamId !== undefined ? { ownerTeamId: patch.ownerTeamId } : {}),
          position: patch.position ?? existing.position,
          updatedAt: new Date(),
        })
        .where(and(eq(folders.companyId, companyId), eq(folders.id, folderId)));
    } catch (error) {
      if (isPostgresError(error, "23505")) throw conflict("Folder slug already exists under this parent");
      throw error;
    }
    return getFolder(companyId, folderId);
  }

  function descendantIdsFromRows(rows: FolderRow[], folderId: string) {
    if (!rows.some((row) => row.id === folderId)) throw notFound("Folder not found");
    const children = new Map<string, string[]>();
    for (const row of rows) {
      if (!row.parentId) continue;
      children.set(row.parentId, [...(children.get(row.parentId) ?? []), row.id]);
    }
    const result = new Set([folderId]);
    const queue = [folderId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const childId of children.get(current) ?? []) {
        if (result.has(childId)) throw unprocessable("Folder hierarchy contains a cycle");
        result.add(childId);
        queue.push(childId);
      }
    }
    return result;
  }

  async function descendantIds(companyId: string, kind: FolderKind, folderId: string) {
    return descendantIdsFromRows(await getRows(companyId, kind), folderId);
  }

  async function moveFolder(
    companyId: string,
    folderId: string,
    input: MoveFolder,
    actor?: AuthorizationActor,
  ): Promise<Folder | null> {
    if (!mutationLockHeld) {
      return withCompanyFolderLock(companyId, (lockedDb) => folderService(lockedDb, true).moveFolder(companyId, folderId, input, actor));
    }
    const existing = await getFolder(companyId, folderId);
    if (!existing) return null;
    if (actor && !(await canActorReadFolder(companyId, existing, actor))) return null;
    await assertMutableFolder(companyId, existing);
    const parentId = input.parentId === undefined ? existing.parentId : input.parentId;
    if (parentId === existing.id) throw unprocessable("A folder cannot be its own parent");
    const rows = await getRows(companyId, existing.kind);
    const descendants = descendantIdsFromRows(rows, existing.id);
    if (parentId && descendants.has(parentId)) throw unprocessable("A folder cannot be moved into its own subtree");
    const parent = await validateParent(companyId, existing.kind, parentId);
    if (parent && actor && !(await canActorReadFolder(companyId, parent, actor))) {
      throw notFound("Parent folder not found");
    }
    const views = buildFolderViews(rows);
    const relativeDepth = Math.max(...Array.from(descendants).map((id) => views.get(id)!.depth - existing.depth + 1));
    if ((parent?.depth ?? 0) + relativeDepth > MAX_FOLDER_DEPTH) {
      throw unprocessable(`Folder depth cannot exceed ${MAX_FOLDER_DEPTH}`);
    }
    if (isReservedRootSlug(existing.kind, parentId, existing.slug)) {
      throw forbidden("Reserved skill folders are system-managed");
    }
    await assertNoSlugConflict(companyId, existing.kind, parentId, existing.slug, existing.id);
    try {
      await db
        .update(folders)
        .set({ parentId, position: input.position, updatedAt: new Date() })
        .where(and(eq(folders.companyId, companyId), eq(folders.id, folderId)));
    } catch (error) {
      if (isPostgresError(error, "23505")) throw conflict("Folder slug already exists under this parent");
      if (isPostgresError(error, "23503")) throw conflict("Parent folder changed during move");
      throw error;
    }
    return getFolder(companyId, folderId);
  }

  async function deleteFolder(
    companyId: string,
    folderId: string,
    actor?: AuthorizationActor,
  ): Promise<Folder | null> {
    if (!mutationLockHeld) {
      return withCompanyFolderLock(companyId, (lockedDb) => folderService(lockedDb, true).deleteFolder(companyId, folderId, actor));
    }
    const existing = await getFolder(companyId, folderId);
    if (!existing) return null;
    if (actor && !(await canActorReadFolder(companyId, existing, actor))) return null;
    await assertMutableFolder(companyId, existing);
    const child = await db
      .select({ id: folders.id })
      .from(folders)
      .where(and(eq(folders.companyId, companyId), eq(folders.parentId, folderId)))
      .then((rows) => rows[0] ?? null);
    if (child) throw conflict("Move or delete nested folders first");
    try {
      await db.delete(folders).where(and(eq(folders.companyId, companyId), eq(folders.id, folderId)));
    } catch (error) {
      if (isPostgresError(error, "23503")) throw conflict("Move or delete nested folders first");
      throw error;
    }
    return existing;
  }

  async function validateSkillFolder(companyId: string, folderId: string, options?: { allowBundled?: boolean }) {
    const folder = await getFolder(companyId, folderId);
    if (!folder || folder.kind !== "skill") throw notFound("Skill folder not found");
    if (!options?.allowBundled && await isFolderInBundledTree(companyId, folder)) {
      throw forbidden("Bundled folders are read-only");
    }
    return folder;
  }

  async function moveItem(companyId: string, input: MoveFolderItem, actor?: AuthorizationActor) {
    if (input.folderId) {
      const target = await getFolder(companyId, input.folderId);
      if (!target) throw notFound("Folder not found");
      if (actor && !(await canActorReadFolder(companyId, target, actor))) throw notFound("Folder not found");
      if (target.kind !== input.kind) throw unprocessable("Folder kind must match item kind");
      if (await isFolderInBundledTree(companyId, target)) throw forbidden("Bundled folders are read-only");
    }
    if (input.kind === "routine") {
      const existingRoutine = await db
        .select({ id: routines.id, folderId: routines.folderId })
        .from(routines)
        .where(and(eq(routines.companyId, companyId), eq(routines.id, input.itemId)))
        .then((rows) => rows[0] ?? null);
      if (!existingRoutine) throw notFound("Routine not found");
      if (actor && existingRoutine.folderId) {
        const sourceFolder = await getFolder(companyId, existingRoutine.folderId);
        if (sourceFolder && !(await canActorReadFolder(companyId, sourceFolder, actor))) {
          throw notFound("Routine not found");
        }
      }
      const row = await db
        .update(routines)
        .set({ folderId: input.folderId ?? null, updatedAt: new Date() })
        .where(and(eq(routines.companyId, companyId), eq(routines.id, input.itemId)))
        .returning({ id: routines.id, folderId: routines.folderId })
        .then((rows) => rows[0] ?? null);
      if (!row) throw notFound("Routine not found");
      return { kind: input.kind, itemId: row.id, folderId: row.folderId ?? null };
    }
    const existing = await db
      .select({ id: companySkills.id, folderId: companySkills.folderId })
      .from(companySkills)
      .where(and(eq(companySkills.companyId, companyId), eq(companySkills.id, input.itemId)))
      .then((rows) => rows[0] ?? null);
    if (!existing) throw notFound("Skill not found");
    if (actor && existing.folderId) {
      const sourceFolder = await getFolder(companyId, existing.folderId);
      if (sourceFolder && !(await canActorReadFolder(companyId, sourceFolder, actor))) {
        throw notFound("Skill not found");
      }
    }
    if (existing.folderId && await isBundledFolder(companyId, existing.folderId)) {
      throw forbidden("Bundled skills cannot be moved");
    }
    const row = await db
      .update(companySkills)
      .set({ folderId: input.folderId ?? null, updatedAt: new Date() })
      .where(and(eq(companySkills.companyId, companyId), eq(companySkills.id, input.itemId)))
      .returning({ id: companySkills.id, folderId: companySkills.folderId })
      .then((rows) => rows[0]!);
    return { kind: input.kind, itemId: row.id, folderId: row.folderId ?? null };
  }

  async function uniqueSiblingSlug(companyId: string, parentId: string | null, baseSlug: string, stableSuffix: string) {
    const siblingSlugs = new Set(await db
      .select({ slug: folders.slug })
      .from(folders)
      .where(and(
        eq(folders.companyId, companyId),
        eq(folders.kind, "skill"),
        parentId === null ? sql`${folders.parentId} is null` : eq(folders.parentId, parentId),
      ))
      .then((rows) => rows.map((row) => row.slug)));
    if (!siblingSlugs.has(baseSlug)) return baseSlug;
    const suffix = normalizeFolderSlug(stableSuffix).slice(0, 24);
    let candidate = `${baseSlug}-${suffix}`;
    let duplicateNumber = 2;
    while (siblingSlugs.has(candidate)) {
      candidate = `${baseSlug}-${suffix}-${duplicateNumber}`;
      duplicateNumber += 1;
    }
    return candidate;
  }

  async function findSystemFolder(companyId: string, systemKey: string) {
    return db
      .select()
      .from(folders)
      .where(and(
        eq(folders.companyId, companyId),
        eq(folders.kind, "skill"),
        eq(folders.systemKey, systemKey),
      ))
      .then((rows) => rows[0] ?? null);
  }

  async function insertSystemFolder(input: {
    companyId: string;
    parentId: string | null;
    name: string;
    slug: string;
    systemKey: string;
  }) {
    const inserted = await db
      .insert(folders)
      .values({
        companyId: input.companyId,
        kind: "skill",
        parentId: input.parentId,
        name: input.name,
        slug: input.slug,
        systemKey: input.systemKey,
        position: await nextPosition(input.companyId, "skill", input.parentId),
      })
      .onConflictDoNothing()
      .returning({ id: folders.id })
      .then((rows) => rows[0] ?? null);
    if (inserted) return (await getFolder(input.companyId, inserted.id))!;
    const existing = await findSystemFolder(input.companyId, input.systemKey);
    return existing ? (await getFolder(input.companyId, existing.id))! : null;
  }

  async function ensureContainer(companyId: string, slug: "bundled" | "my" | "projects", name: string) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const existingSystem = await findSystemFolder(companyId, slug);
      if (existingSystem) return (await getFolder(companyId, existingSystem.id))!;
      const squatted = await db
        .select({ id: folders.id })
        .from(folders)
        .where(and(
          eq(folders.companyId, companyId),
          eq(folders.kind, "skill"),
          sql`${folders.parentId} is null`,
          eq(folders.slug, slug),
        ))
        .then((rows) => rows[0] ?? null);
      if (squatted) {
        await db
          .update(folders)
          .set({ slug: await uniqueSiblingSlug(companyId, null, slug, squatted.id.slice(0, 8)), updatedAt: new Date() })
          .where(and(eq(folders.companyId, companyId), eq(folders.id, squatted.id)));
      }
      const created = await insertSystemFolder({ companyId, parentId: null, name, slug, systemKey: slug });
      if (created) return created;
    }
    throw conflict(`Could not create ${name} folder`);
  }

  async function uniqueSystemSlug(
    companyId: string,
    parentId: string,
    baseSlug: string,
    systemKey: string,
    stableSuffix = systemKey.split(":").at(-1) ?? systemKey,
  ) {
    const existingSystem = await db
      .select({ id: folders.id })
      .from(folders)
      .where(and(eq(folders.companyId, companyId), eq(folders.kind, "skill"), eq(folders.systemKey, systemKey)))
      .then((rows) => rows[0] ?? null);
    if (existingSystem) return { id: existingSystem.id, slug: null };
    return {
      id: null,
      slug: await uniqueSiblingSlug(companyId, parentId, baseSlug, stableSuffix),
    };
  }

  async function ensureMyFolder(companyId: string, userId: string, userName: string | null, requestedSlug?: string | null): Promise<Folder> {
    if (!mutationLockHeld) {
      return withCompanyFolderLock(companyId, (lockedDb) => folderService(lockedDb, true).ensureMyFolder(companyId, userId, userName, requestedSlug));
    }
    const parent = await ensureContainer(companyId, "my", "My Skills");
    const systemKey = `my:${userId}`;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const resolved = await uniqueSystemSlug(companyId, parent.id, requestedSlug ?? normalizeFolderSlug(userName ?? userId), systemKey);
      if (resolved.id) return (await getFolder(companyId, resolved.id))!;
      const created = await insertSystemFolder({
        companyId,
        parentId: parent.id,
        name: userName?.trim() || "My Skills",
        slug: resolved.slug!,
        systemKey,
      });
      if (created) return created;
    }
    throw conflict("Could not create personal skill folder");
  }

  async function ensureProjectFolder(companyId: string, projectId: string, projectName: string): Promise<Folder> {
    if (!mutationLockHeld) {
      return withCompanyFolderLock(companyId, (lockedDb) => folderService(lockedDb, true).ensureProjectFolder(companyId, projectId, projectName));
    }
    const parent = await ensureContainer(companyId, "projects", "Projects");
    const systemKey = `project:${projectId}`;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const resolved = await uniqueSystemSlug(companyId, parent.id, normalizeFolderSlug(projectName), systemKey);
      if (resolved.id) return (await getFolder(companyId, resolved.id))!;
      const created = await insertSystemFolder({
        companyId,
        parentId: parent.id,
        name: projectName,
        slug: resolved.slug!,
        systemKey,
      });
      if (created) return created;
    }
    throw conflict("Could not create project skill folder");
  }

  async function findCurrentBundledCategory(companyId: string, systemKey: string, name: string) {
    const rows = await getRows(companyId, "skill");
    const existing = rows.find((row) => row.systemKey === systemKey);
    if (!existing || existing.name !== name || !rows.some((row) => row.systemKey === "bundled")) return null;
    return buildFolderViews(rows).get(existing.id) ?? null;
  }

  async function ensureBundledCategory(companyId: string, category: string): Promise<Folder> {
    const name = normalizeName(category);
    const slug = normalizeFolderSlug(category);
    const systemKey = `bundled:${slug}`;
    if (!mutationLockHeld) {
      const current = await findCurrentBundledCategory(companyId, systemKey, name);
      if (current) return current;
      return withCompanyFolderLock(companyId, (lockedDb) => folderService(lockedDb, true).ensureBundledCategory(companyId, category));
    }
    const root = await ensureContainer(companyId, "bundled", "Bundled");
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const resolved = await uniqueSystemSlug(companyId, root.id, slug, systemKey, "bundled");
      if (resolved.id) {
        const existing = await getFolder(companyId, resolved.id);
        if (!existing) continue;
        if (existing.name === name) return existing;
        await db
          .update(folders)
          .set({ name, updatedAt: new Date() })
          .where(and(eq(folders.companyId, companyId), eq(folders.id, existing.id)));
        return (await getFolder(companyId, existing.id))!;
      }
      const created = await insertSystemFolder({
        companyId,
        parentId: root.id,
        name,
        slug: resolved.slug!,
        systemKey,
      });
      if (created) return created;
    }
    throw conflict("Could not create bundled skill folder");
  }

  async function emptyBundledCategoryIds(companyId: string, retainedCategories: string[], rows: FolderRow[]) {
    const root = rows.find((row) => row.kind === "skill" && row.systemKey === "bundled");
    if (!root) return [];
    const retainedSystemKeys = new Set(
      retainedCategories.map((category) => `bundled:${normalizeFolderSlug(category)}`),
    );
    const candidates = rows.filter((row) => row.parentId === root.id && row.systemKey?.startsWith("bundled:")
      && !retainedSystemKeys.has(row.systemKey));
    if (candidates.length === 0) return [];
    const usedFolderIds = new Set(
      await db
        .select({ folderId: companySkills.folderId })
        .from(companySkills)
        .where(eq(companySkills.companyId, companyId))
        .then((skills) => skills.flatMap((skill) => skill.folderId ? [skill.folderId] : [])),
    );
    const parentIds = new Set(rows.flatMap((row) => row.parentId ? [row.parentId] : []));
    return candidates.filter((row) => !usedFolderIds.has(row.id) && !parentIds.has(row.id)).map((row) => row.id);
  }

  async function pruneEmptyBundledCategories(companyId: string, retainedCategories: string[]): Promise<void> {
    if (!mutationLockHeld) {
      if ((await emptyBundledCategoryIds(companyId, retainedCategories, await getRows(companyId, "skill"))).length === 0) return;
      return withCompanyFolderLock(companyId, (lockedDb) => folderService(lockedDb, true).pruneEmptyBundledCategories(companyId, retainedCategories));
    }
    for (const id of await emptyBundledCategoryIds(companyId, retainedCategories, await getRows(companyId, "skill"))) {
      await db.delete(folders).where(and(eq(folders.companyId, companyId), eq(folders.id, id)));
    }
  }

  return {
    list,
    listViews,
    descendantIdsFromViews,
    create,
    update,
    moveFolder,
    deleteFolder,
    moveItem,
    getFolder,
    getById,
    canActorReadFolder,
    descendantIds,
    validateSkillFolder,
    ensureMyFolder,
    ensureProjectFolder,
    ensureBundledCategory,
    pruneEmptyBundledCategories,
  };
}
