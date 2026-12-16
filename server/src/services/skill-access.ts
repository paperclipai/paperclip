import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestHandler } from 'express';
import { and, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { activityLog, companySkills, companySkillSources, projectSkillSources, projects, type Db } from '@paperclipai/db';
import { textAsUuid } from '../database-id-filter.js';
import { authorizationService, projectReadSqlCondition, type AuthorizationActor } from './authorization.js';
import { notFound } from '../errors.js';

// Carries the authenticated identity through shared services, including native API dispatch.
// Background operations must install their stored, revalidated setup identity explicitly.
type SkillRequestReadCache = {
  visibleSourceIds: WeakMap<object, Map<string, Promise<string[] | null>>>;
  skillsById: WeakMap<object, Map<string, unknown>>;
  skillsByRouteRef: WeakMap<object, Map<string, unknown>>;
};

type SkillAccessContext = {
  actor: AuthorizationActor;
  readCache?: SkillRequestReadCache;
};

export type SkillRequestLookupCache = {
  getById<T>(companyId: string, id: string): T | undefined;
  setById<T>(companyId: string, id: string, value: T): void;
  getByRouteRef<T>(companyId: string, ref: string): T | undefined;
  setByRouteRef<T>(companyId: string, ref: string, value: T): void;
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
  const readCache: SkillRequestReadCache | undefined =
    req.method === 'GET' || req.method === 'HEAD'
      ? {
          visibleSourceIds: new WeakMap(),
          skillsById: new WeakMap(),
          skillsByRouteRef: new WeakMap(),
        }
      : undefined;
  contexts.run({ actor: req.actor, readCache }, next);
};

export function currentSkillRequestLookupCache(
  db: object,
  actor?: AuthorizationActor,
): SkillRequestLookupCache | null {
  const store = contexts.getStore();
  if (!store?.readCache) return null;
  if (actor !== undefined && actor !== store.actor) return null;
  const readCache = store.readCache;
  const byId = () => {
    let map = readCache.skillsById.get(db);
    if (!map) {
      map = new Map();
      readCache.skillsById.set(db, map);
    }
    return map;
  };
  const byRouteRef = () => {
    let map = readCache.skillsByRouteRef.get(db);
    if (!map) {
      map = new Map();
      readCache.skillsByRouteRef.set(db, map);
    }
    return map;
  };
  return {
    getById: <T>(companyId: string, id: string) => byId().get(`${companyId}:${id}`) as T | undefined,
    setById: <T>(companyId: string, id: string, value: T) => { byId().set(`${companyId}:${id}`, value); },
    getByRouteRef: <T>(companyId: string, ref: string) => byRouteRef().get(`${companyId}:${ref}`) as T | undefined,
    setByRouteRef: <T>(companyId: string, ref: string, value: T) => { byRouteRef().set(`${companyId}:${ref}`, value); },
  };
}

export function invalidateSkillRequestCache(db: object, companyId: string): void {
  const readCache = contexts.getStore()?.readCache;
  if (!readCache) return;
  const prefix = `${companyId}:`;
  readCache.visibleSourceIds.get(db)?.delete(companyId);
  for (const cache of [readCache.skillsById.get(db), readCache.skillsByRouteRef.get(db)]) {
    if (!cache) continue;
    for (const key of cache.keys()) {
      if (key.startsWith(prefix)) cache.delete(key);
    }
  }
}

export function skillAccessService(db: Db, actor = currentSkillActor()) {
  function canReadCompany(companyId: string) {
    return actor?.type !== 'none' && !(actor?.type === 'agent' && actor.companyId !== companyId)
      && !(actor?.type === 'board' && actor.companyIds && !actor.companyIds.includes(companyId)
        && actor.source !== 'local_implicit' && !actor.isInstanceAdmin);
  }
  async function projectIds(companyId: string, sourceId?: string) {
    const bindings = await db.select({ sourceId: projectSkillSources.sourceId, projectId: projectSkillSources.projectId })
      .from(projectSkillSources).where(and(eq(projectSkillSources.companyId, companyId), isNotNull(projectSkillSources.sourceId),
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
    const sources = await db.select({ id: companySkillSources.id, scope: companySkillSources.accessScope })
      .from(companySkillSources).where(eq(companySkillSources.companyId, companyId));
    if (!sources.some(source => source.scope !== 'company')) {
      return sources.map(source => source.id);
    }
    const permitted = new Set((await projectIds(companyId)).map(binding => binding.sourceId));
    return sources.filter(source => source.scope === 'company' || permitted.has(source.id)).map(source => source.id);
  }
  async function visibleSourceIds(companyId: string) {
    const store = contexts.getStore();
    if (!store?.readCache || actor !== store.actor) {
      return loadVisibleSourceIds(companyId);
    }
    let byCompany = store.readCache.visibleSourceIds.get(db);
    if (!byCompany) {
      byCompany = new Map();
      store.readCache.visibleSourceIds.set(db, byCompany);
    }
    const existing = byCompany.get(companyId);
    if (existing) return existing;
    const pending = loadVisibleSourceIds(companyId).catch((error) => {
      if (byCompany.get(companyId) === pending) byCompany.delete(companyId);
      throw error;
    });
    byCompany.set(companyId, pending);
    return pending;
  }
  function skillConditionFromSourceIds(ids: string[] | null) {
    if (ids === null) return sql`true`;
    return or(isNull(companySkills.accessSourceId), ids.length ? inArray(companySkills.accessSourceId, ids) : sql`false`)!;
  }
  async function condition(companyId: string) {
    if (!canReadCompany(companyId)) return sql`false`;
    return skillConditionFromSourceIds(await visibleSourceIds(companyId));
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
  return { canReadCompany, condition, projectIds, visibleSourceIds, assertSkill, assertSource, activityCondition };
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
