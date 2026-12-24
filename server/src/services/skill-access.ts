import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestHandler } from 'express';
import { and, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { activityLog, companyMemberships, companySkills, companySkillSources, heartbeatRuns, projectSkillSources, projects, type Db } from '@paperclipai/db';
import { isUuidLike, type CompanySkill } from '@paperclipai/shared';
import { inUuidArray, textAsUuid } from '../database-id-filter.js';
import { authorizationService, projectReadSqlCondition, type AuthorizationActor } from './authorization.js';
import { notFound } from '../errors.js';

// Carries the authenticated identity through shared services, including native API dispatch.
// Background operations must install their stored, revalidated setup identity explicitly.
type SkillRequestReadCache = {
  visibleSourceIds?: WeakMap<object, Map<string, Promise<string[] | null>>>;
  runAuthorizedSkillIds?: WeakMap<object, Map<string, Promise<string[]>>>;
  skillsById?: WeakMap<object, Map<string, CompanySkill>>;
  skillsByRouteRef?: WeakMap<object, Map<string, CompanySkill>>;
};

type SkillAccessContext = {
  actor: AuthorizationActor;
  readCacheEnabled?: boolean;
  readCache?: SkillRequestReadCache;
};

export type SkillRequestLookupCache = {
  getById(companyId: string, id: string): CompanySkill | undefined;
  setById(companyId: string, id: string, value: CompanySkill): void;
  getByRouteRef(companyId: string, ref: string): CompanySkill | undefined;
  setByRouteRef(companyId: string, ref: string, value: CompanySkill): void;
};

const contexts = new AsyncLocalStorage<SkillAccessContext>();
export const currentSkillActor = () => contexts.getStore()?.actor;
export function withSkillActor<T>(actor: AuthorizationActor, operation: () => T): T {
  return contexts.run({ actor }, operation);
}
export const skillAccessRequestContext: RequestHandler = (req, _res, next) => {
  const existing = contexts.getStore();
  if (existing && existing.actor === req.actor) {
    next();
    return;
  }
  contexts.run({
    actor: req.actor,
    readCacheEnabled: req.method === 'GET' || req.method === 'HEAD',
  }, next);
};

function ensureDbCacheMap<V>(
  weakMap: WeakMap<object, Map<string, V>> | undefined,
  assign: (created: WeakMap<object, Map<string, V>>) => void,
  db: object,
): Map<string, V> {
  let target = weakMap;
  if (!target) {
    target = new WeakMap<object, Map<string, V>>();
    assign(target);
  }
  let map = target.get(db);
  if (!map) {
    map = new Map<string, V>();
    target.set(db, map);
  }
  return map;
}

export function currentSkillRequestLookupCache(
  db: object,
  actor?: AuthorizationActor,
): SkillRequestLookupCache | null {
  const store = contexts.getStore();
  if (!store?.readCacheEnabled) return null;
  if (actor !== undefined && actor !== store.actor) return null;
  return {
    getById: (companyId, id) => store.readCache?.skillsById?.get(db)?.get(`${companyId}:${id}`),
    setById: (companyId, id, value) => {
      const readCache = (store.readCache ??= {});
      ensureDbCacheMap(readCache.skillsById, (created) => {
        readCache.skillsById = created;
      }, db).set(`${companyId}:${id}`, value);
    },
    getByRouteRef: (companyId, ref) => store.readCache?.skillsByRouteRef?.get(db)?.get(`${companyId}:${ref}`),
    setByRouteRef: (companyId, ref, value) => {
      const readCache = (store.readCache ??= {});
      ensureDbCacheMap(readCache.skillsByRouteRef, (created) => {
        readCache.skillsByRouteRef = created;
      }, db).set(`${companyId}:${ref}`, value);
    },
  };
}

export function invalidateSkillRequestCache(db: object, companyId: string): void {
  const readCache = contexts.getStore()?.readCache;
  if (!readCache) return;
  const prefix = `${companyId}:`;
  readCache.visibleSourceIds?.get(db)?.delete(companyId);
  for (const cache of [readCache.skillsById?.get(db), readCache.skillsByRouteRef?.get(db)]) {
    if (!cache) continue;
    for (const key of cache.keys()) {
      if (key.startsWith(prefix)) cache.delete(key);
    }
  }
}

/** The project bindings that grant access to a company's project-scoped skill source. */
function sourceBindingRule(companyId: string) {
  return and(eq(projectSkillSources.companyId, companyId), isNotNull(projectSkillSources.sourceId))!;
}

export function skillAccessService(db: Db, actor = currentSkillActor()) {
  function canReadCompany(companyId: string) {
    return actor?.type !== 'none' && !(actor?.type === 'agent' && actor.companyId !== companyId)
      && !(actor?.type === 'board' && actor.companyIds && !actor.companyIds.includes(companyId)
        && actor.source !== 'local_implicit' && !actor.isInstanceAdmin);
  }
  async function projectIds(companyId: string, sourceId?: string) {
    const bindings = await db.select({ sourceId: projectSkillSources.sourceId, projectId: projectSkillSources.projectId })
      .from(projectSkillSources).where(and(sourceBindingRule(companyId),
        ...(sourceId ? [eq(projectSkillSources.sourceId, sourceId)] : [])));
    if (!actor) return bindings;
    const access = authorizationService(db);
    const ids = [...new Set(bindings.map(binding => binding.projectId))];
    const decisions = await access.decideReads(actor, ids.map(projectId => ({ type: 'project', companyId, projectId })));
    const allowed = new Set(ids.filter((_, index) => decisions[index]?.allowed));
    return bindings.filter(binding => allowed.has(binding.projectId));
  }
  async function loadVisibleSourceIds(companyId: string) {
    if (!canReadCompany(companyId)) return [];
    if (!actor) return null;
    // One read returns every source with the projects bound to it, so a library
    // with project-scoped sources needs no separate binding query.
    const sources = await db.select({
      id: companySkillSources.id,
      scope: companySkillSources.accessScope,
      // The outer column is qualified explicitly: a single-table select renders it unqualified.
      projectIds: sql<string[] | null>`case when ${companySkillSources.accessScope} = 'company' then null else (
        select json_agg(distinct ${projectSkillSources.projectId}) from ${projectSkillSources}
        where ${sourceBindingRule(companyId)} and ${projectSkillSources.sourceId} = "company_skill_sources"."id") end`,
    }).from(companySkillSources).where(eq(companySkillSources.companyId, companyId));
    const boundProjectIds = [...new Set(sources.flatMap(source => source.scope === 'company' ? [] : source.projectIds ?? []))];
    if (!boundProjectIds.length) {
      return sources.filter(source => source.scope === 'company').map(source => source.id);
    }
    const decisions = await authorizationService(db).decideReads(actor,
      boundProjectIds.map(projectId => ({ type: 'project', companyId, projectId })));
    const readable = new Set(boundProjectIds.filter((_, index) => decisions[index]?.allowed));
    return sources.filter(source => source.scope === 'company'
      || (source.projectIds ?? []).some(projectId => readable.has(projectId))).map(source => source.id);
  }
  async function visibleSourceIds(companyId: string) {
    const store = contexts.getStore();
    if (!store?.readCacheEnabled || actor !== store.actor) {
      return loadVisibleSourceIds(companyId);
    }
    const readCache = (store.readCache ??= {});
    const byCompany = ensureDbCacheMap(readCache.visibleSourceIds, (created) => {
      readCache.visibleSourceIds = created;
    }, db);
    const existing = byCompany.get(companyId);
    if (existing) return existing;
    const pending = loadVisibleSourceIds(companyId).catch((error) => {
      if (byCompany.get(companyId) === pending) byCompany.delete(companyId);
      throw error;
    });
    byCompany.set(companyId, pending);
    return pending;
  }
  async function loadRunAuthorizedSkillIds(companyId: string): Promise<string[]> {
    if (
      actor?.type !== 'agent' ||
      actor.source !== 'agent_jwt' ||
      !actor.agentId ||
      !actor.runId ||
      !isUuidLike(actor.runId)
    ) {
      return [];
    }
    const [row] = await db
      .select({
        skillIds: sql<unknown>`${heartbeatRuns.contextSnapshot}->'userAuthorizedSkillIds'`,
      })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.id, actor.runId),
        eq(heartbeatRuns.companyId, companyId),
        eq(heartbeatRuns.agentId, actor.agentId),
        inArray(heartbeatRuns.status, ['queued', 'running']),
      ))
      .limit(1);
    if (!Array.isArray(row?.skillIds)) return [];
    return [...new Set(
      row.skillIds.filter((id): id is string => typeof id === 'string' && isUuidLike(id)),
    )];
  }
  async function runAuthorizedSkillIds(companyId: string): Promise<string[]> {
    if (
      actor?.type !== 'agent' ||
      actor.source !== 'agent_jwt' ||
      !actor.agentId ||
      !actor.runId ||
      !isUuidLike(actor.runId)
    ) {
      return [];
    }
    const store = contexts.getStore();
    if (!store?.readCacheEnabled || actor !== store.actor) {
      return loadRunAuthorizedSkillIds(companyId);
    }
    const readCache = (store.readCache ??= {});
    const byCompany = ensureDbCacheMap(readCache.runAuthorizedSkillIds, (created) => {
      readCache.runAuthorizedSkillIds = created;
    }, db);
    const existing = byCompany.get(companyId);
    if (existing) return existing;
    const pending = loadRunAuthorizedSkillIds(companyId).catch((error) => {
      if (byCompany.get(companyId) === pending) byCompany.delete(companyId);
      throw error;
    });
    byCompany.set(companyId, pending);
    return pending;
  }
  function skillConditionFromSourceIds(ids: string[] | null, authorizedSkillIds: string[] = []) {
    if (ids === null) return sql`true`;
    return or(
      isNull(companySkills.accessSourceId),
      ids.length ? inArray(companySkills.accessSourceId, ids) : sql`false`,
      ...(authorizedSkillIds.length ? [inUuidArray(companySkills.id, authorizedSkillIds)] : []),
    )!;
  }
  async function condition(companyId: string, options?: { includeRunGrants?: boolean }) {
    if (!canReadCompany(companyId)) return sql`false`;
    const [ids, authorizedSkillIds] = await Promise.all([
      visibleSourceIds(companyId),
      options?.includeRunGrants === false ? Promise.resolve([] as string[]) : runAuthorizedSkillIds(companyId),
    ]);
    return skillConditionFromSourceIds(ids, authorizedSkillIds);
  }
  async function assertSkill(companyId: string, skillId: string) {
    const [row] = await db.select({ id: companySkills.id }).from(companySkills)
      .where(and(eq(companySkills.companyId, companyId), eq(companySkills.id, skillId), await condition(companyId)));
    if (!row) throw notFound('Skill not found');
  }
  async function assertSource(companyId: string, sourceId: string) {
    const ids = await visibleSourceIds(companyId);
    if (ids !== null && !ids.includes(sourceId)) throw notFound('Skill source not found');
  }
  async function activityCondition(companyId: string, entityType?: string) {
    if (!actor) return sql<boolean>`true`;
    const needsSkillAccess = !entityType || entityType === 'company_skill' || entityType === 'company_skill_source';
    const needsProjectAccess = !entityType || entityType === 'project';
    if (!needsSkillAccess && !needsProjectAccess) return sql<boolean>`true`;
    const [ids, projectCondition] = await Promise.all([
      needsSkillAccess ? visibleSourceIds(companyId) : Promise.resolve<string[] | null>(null),
      needsProjectAccess ? projectReadSqlCondition(db, actor) : Promise.resolve<SQL<boolean> | null>(null),
    ]);
    const entityUuid = textAsUuid(activityLog.entityId);
    const clauses: SQL<boolean>[] = [];
    if (needsSkillAccess) {
      const skillCondition = canReadCompany(companyId) ? skillConditionFromSourceIds(ids) : sql`false`;
      if (!entityType || entityType === 'company_skill') {
        clauses.push(sql<boolean>`(${activityLog.entityType} != 'company_skill' or exists (
          select 1 from ${companySkills} where ${companySkills.companyId} = ${companyId}
            and ${companySkills.id} = ${entityUuid} and ${skillCondition}))`);
      }
      if (!entityType || entityType === 'company_skill_source') {
        clauses.push(sql<boolean>`(${activityLog.entityType} != 'company_skill_source' or ${ids?.length ? inArray(activityLog.entityId, ids) : sql`false`})`);
      }
    }
    if (needsProjectAccess && projectCondition) {
      clauses.push(sql<boolean>`(${activityLog.entityType} != 'project' or exists (
        select 1 from ${projects} where ${projects.companyId} = ${companyId}
          and ${projects.id} = ${entityUuid} and ${projectCondition}))`);
    }
    return clauses.length ? and(...clauses)! : sql<boolean>`true`;
  }
  /**
   * Batch-verifies which of `invokingUserIdsBySkillId`'s skill IDs are readable by at least
   * one active human invoker in `companyId`, reusing this service's source-binding rules.
   */
  async function filterUserReadableSkillIds(
    companyId: string,
    invokingUserIdsBySkillId: Map<string, Set<string>>,
  ): Promise<string[]> {
    const skillIds = [...invokingUserIdsBySkillId.keys()].filter(isUuidLike);
    if (skillIds.length === 0) return [];
    const candidateUserIds = [
      ...new Set(skillIds.flatMap(skillId => [...(invokingUserIdsBySkillId.get(skillId) ?? [])])),
    ];
    if (candidateUserIds.length === 0) return [];

    const allowLocalBoard = process.env.PAPERCLIP_DEPLOYMENT_MODE !== 'authenticated';
    const nonLocalCandidates = candidateUserIds.filter(id => id !== 'local-board');
    const activeMemberships = nonLocalCandidates.length > 0
      ? await db.select({ principalId: companyMemberships.principalId })
          .from(companyMemberships)
          .where(and(
            eq(companyMemberships.companyId, companyId),
            eq(companyMemberships.principalType, 'user'),
            eq(companyMemberships.status, 'active'),
            sql`${companyMemberships.principalId} = any(${sql.param(nonLocalCandidates)}::text[])`,
          ))
      : [];

    const verifiedUserIds = new Set(activeMemberships.map(row => row.principalId));
    if (allowLocalBoard && candidateUserIds.includes('local-board')) {
      verifiedUserIds.add('local-board');
    }
    if (verifiedUserIds.size === 0) return [];

    const skillRows = await db
      .select({
        id: companySkills.id,
        accessSourceId: companySkills.accessSourceId,
        accessScope: companySkillSources.accessScope,
      })
      .from(companySkills)
      .leftJoin(
        companySkillSources,
        and(eq(companySkillSources.id, companySkills.accessSourceId), eq(companySkillSources.companyId, companyId)),
      )
      .where(and(eq(companySkills.companyId, companyId), inUuidArray(companySkills.id, skillIds)));

    const projectScopedSourceIds = [
      ...new Set(skillRows.filter(row => row.accessSourceId && row.accessScope === 'projects').map(row => row.accessSourceId!)),
    ];
    const bindings = projectScopedSourceIds.length > 0
      ? await db
          .select({
            sourceId: projectSkillSources.sourceId,
            projectId: projectSkillSources.projectId,
          })
          .from(projectSkillSources)
          .where(and(sourceBindingRule(companyId), inUuidArray(projectSkillSources.sourceId, projectScopedSourceIds)))
      : [];

    const boundProjectIds = [...new Set(bindings.map(binding => binding.projectId))];
    const bindingsBySourceId = new Map<string, string[]>();
    for (const binding of bindings) {
      if (!binding.sourceId) continue;
      let list = bindingsBySourceId.get(binding.sourceId);
      if (!list) {
        list = [];
        bindingsBySourceId.set(binding.sourceId, list);
      }
      list.push(binding.projectId);
    }

    const readableProjectsByUserId = new Map<string, Set<string>>();
    if (boundProjectIds.length > 0) {
      const auth = authorizationService(db);
      const orderedUserIds = [...verifiedUserIds];
      const userActors: AuthorizationActor[] = orderedUserIds.map(userId =>
        userId === 'local-board'
          ? { type: 'board', userId, companyIds: [companyId], source: 'local_implicit', isInstanceAdmin: true }
          : { type: 'board', userId, companyIds: [companyId], source: 'session' },
      );
      const projectResources = boundProjectIds.map(projectId => ({ type: 'project' as const, companyId, projectId }));
      const decisionsByActor = await auth.decideReadsForActors(userActors, projectResources);
      for (let actorIndex = 0; actorIndex < orderedUserIds.length; actorIndex += 1) {
        const userId = orderedUserIds[actorIndex]!;
        const decisions = decisionsByActor[actorIndex] ?? [];
        readableProjectsByUserId.set(
          userId,
          new Set(boundProjectIds.filter((_, projectIndex) => decisions[projectIndex]?.allowed)),
        );
      }
    }

    const authorized: string[] = [];
    for (const row of skillRows) {
      const invokers = [...(invokingUserIdsBySkillId.get(row.id) ?? [])].filter(id => verifiedUserIds.has(id));
      if (invokers.length === 0) continue;
      if (!row.accessSourceId || row.accessScope === 'company') {
        authorized.push(row.id);
        continue;
      }
      if (row.accessScope !== 'projects') continue;
      const sourceProjectIds = bindingsBySourceId.get(row.accessSourceId) ?? [];
      const readableByInvoker = invokers.some(userId => {
        const readableProjects = readableProjectsByUserId.get(userId);
        return Boolean(readableProjects && sourceProjectIds.some(projectId => readableProjects.has(projectId)));
      });
      if (readableByInvoker) authorized.push(row.id);
    }
    return authorized;
  }
  return { canReadCompany, condition, projectIds, visibleSourceIds, runAuthorizedSkillIds, filterUserReadableSkillIds, assertSkill, assertSource, activityCondition };
}

/** Independent editable forks retain the originating project set at creation.
 * Membership/visibility remain dynamic; later repository attachments grant no access.
 */
export async function retainProjectSkillAccess(db: Db, companyId: string, sourceId: string | null | undefined) {
  if (!sourceId) return null;
  return db.transaction(async tx => {
    const [source] = await tx.select().from(companySkillSources).where(and(
      eq(companySkillSources.companyId, companyId), eq(companySkillSources.id, sourceId)));
    if (!source || source.removedAt || source.accessScope !== 'projects') return sourceId;
    const origins = await tx.select({ projectId: projectSkillSources.projectId }).from(projectSkillSources)
      .where(and(eq(projectSkillSources.companyId, companyId), eq(projectSkillSources.sourceId, sourceId)));
    const id = randomUUID();
    await tx.insert(companySkillSources).values({ id, companyId, repositoryId: source.repositoryId,
      repositoryUrl: source.repositoryUrl, fullName: source.fullName, trackingRef: source.trackingRef,
      accessScope: 'projects', removedAt: new Date(), enabled: false, automaticUpdates: false });
    const projectIds = [...new Set(origins.map(origin => origin.projectId))];
    if (projectIds.length) await tx.insert(projectSkillSources).values(projectIds.map(projectId => ({
      companyId, projectId, sourceId: id, repositoryUrl: source.repositoryUrl, trackingRef: source.trackingRef,
      active: false, status: 'ready' as const,
    })));
    return id;
  });
}
