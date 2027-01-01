import { AsyncLocalStorage } from "node:async_hooks";
import type { RequestHandler, Response } from "express";
import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import { teamMembers, teams } from "@paperclipai/db";

export const AUTHORIZATION_READ_MAX_AGE_MS = 2_000;

type ReadScope = { open: boolean; check?: boolean; entries: Map<string, { value: Promise<unknown>; readAt: number }> };

const reads = new AsyncLocalStorage<ReadScope>();

type SeededActorAgent = {
  id: string;
  companyId: string;
  role: string;
  status: string;
  reportsTo: string | null;
  permissions: Record<string, unknown> | null | undefined;
  readAt: number;
};

type SeededActorRunPolicy = {
  runId: string;
  companyId: string;
  agentId: string;
  executionPolicy: unknown;
  readAt: number;
};

type SeededActorAuthorizationContext = {
  db: unknown;
  agent?: SeededActorAgent;
  runPolicy?: SeededActorRunPolicy;
};

const seededActorContexts = new WeakMap<object, SeededActorAuthorizationContext>();

export function clearSeededActorAuthorizationContext(actor: object | null | undefined) {
  if (actor && typeof actor === "object") {
    seededActorContexts.delete(actor);
  }
}

export function seedActorAuthorizationContext(
  actor: object,
  context: {
    db: unknown;
    agent?: Omit<SeededActorAgent, "readAt"> & { readAt?: number };
    runPolicy?: Omit<SeededActorRunPolicy, "readAt"> & { readAt?: number };
  },
  res?: Response,
) {
  const now = Date.now();
  const agentReadAt = context.agent ? (context.agent.readAt ?? now) : undefined;
  const agent = context.agent && agentReadAt !== undefined && now - agentReadAt <= AUTHORIZATION_READ_MAX_AGE_MS
    ? { ...context.agent, readAt: agentReadAt }
    : undefined;
  const runReadAt = context.runPolicy ? (context.runPolicy.readAt ?? now) : undefined;
  const runPolicy = context.runPolicy && runReadAt !== undefined && now - runReadAt <= AUTHORIZATION_READ_MAX_AGE_MS
    ? { ...context.runPolicy, readAt: runReadAt }
    : undefined;
  if (!agent && !runPolicy) {
    seededActorContexts.delete(actor);
    return;
  }
  seededActorContexts.set(actor, { db: context.db, agent, runPolicy });
  if (res && typeof res.once === "function") {
    const clear = () => {
      clearSeededActorAuthorizationContext(actor);
    };
    res.once("finish", clear);
    res.once("close", clear);
  }
}

export function readSeededActorAgent(actor: object | null | undefined, db: unknown, agentId: string) {
  if (!actor || authorizationCheckScopeActive()) return undefined;
  const entry = seededActorContexts.get(actor);
  const agent = entry && entry.db === db ? entry.agent : undefined;
  if (!agent || Date.now() - agent.readAt > AUTHORIZATION_READ_MAX_AGE_MS) return undefined;
  if (agent.id !== agentId) return undefined;
  const { readAt: _readAt, ...row } = agent;
  return row;
}

function readVerifiedSeededRun(
  actor: object | null | undefined,
  db: unknown,
  runId: string,
  companyId: string,
  agentId: string,
) {
  if (!actor || authorizationCheckScopeActive()) return undefined;
  const entry = seededActorContexts.get(actor);
  const run = entry && entry.db === db ? entry.runPolicy : undefined;
  if (!run || Date.now() - run.readAt > AUTHORIZATION_READ_MAX_AGE_MS) return undefined;
  if (run.runId !== runId || run.companyId !== companyId || run.agentId !== agentId) return undefined;
  return run;
}

function asExecutionPolicyRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function readSeededActorRunPolicy(
  actor: object | null | undefined,
  db: unknown,
  runId: string,
  companyId: string,
  agentId: string,
) {
  const run = readVerifiedSeededRun(actor, db, runId, companyId, agentId);
  if (!run) return undefined;
  const executionPolicy = asExecutionPolicyRecord(run.executionPolicy);
  return executionPolicy ? { companyId: run.companyId, executionPolicy } : null;
}

export function readSeededActorRunRow(
  actor: object | null | undefined,
  db: unknown,
  runId: string,
  companyId: string,
  agentId: string,
) {
  const run = readVerifiedSeededRun(actor, db, runId, companyId, agentId);
  if (!run) return undefined;
  const executionPolicy = asExecutionPolicyRecord(run.executionPolicy);
  return {
    companyId: run.companyId,
    agentId: run.agentId,
    contextSnapshot: executionPolicy ? { executionPolicy } : {},
  };
}

/** One authorization pass, never the mutation or a later reauthorization. */
export function withFreshAuthorizationReads<T>(check: () => Promise<T>): Promise<T> {
  const scope: ReadScope = { open: true, check: true, entries: new Map() };
  return reads.run(scope, async () => {
    try { return await check(); }
    finally { scope.open = false; scope.entries.clear(); }
  });
}

export function readOncePerAuthorizationCheck<T>(key: string, read: () => Promise<T>): Promise<T> {
  return authorizationCheckScopeActive() ? readOncePerRequest(key, read) : read();
}

export function authorizationCheckScopeActive(): boolean {
  const scope = reads.getStore();
  return scope?.check === true && scope.open;
}

function closeWhenResponseStarts(res: Response, close: () => void) {
  const { write, flushHeaders, writeHead, end } = res;
  if (typeof write === "function") {
    res.write = function (this: Response, ...args: Parameters<Response["write"]>) {
      close();
      return write.apply(this, args);
    } as Response["write"];
  }
  if (typeof flushHeaders === "function") {
    res.flushHeaders = function (this: Response) {
      close();
      return flushHeaders.call(this);
    };
  }
  if (typeof writeHead === "function") {
    res.writeHead = function (this: Response, ...args: Parameters<Response["writeHead"]>) {
      close();
      return writeHead.apply(this, args);
    } as Response["writeHead"];
  }
  if (typeof end === "function") {
    res.end = function (this: Response, ...args: unknown[]) {
      close();
      return (end as (...endArgs: unknown[]) => Response).apply(this, args);
    } as Response["end"];
  }
  res.once("finish", close);
  res.once("close", close);
}

export const authorizationReadScope: RequestHandler = (req, res, next) => {
  const actor = req.actor;
  const clearSeed = () => {
    clearSeededActorAuthorizationContext(actor);
    if (req.actor !== actor) {
      clearSeededActorAuthorizationContext(req.actor);
    }
  };
  if (req.method !== "GET" && req.method !== "HEAD") {
    closeWhenResponseStarts(res, clearSeed);
    next();
    return;
  }
  const scope: ReadScope = { open: true, entries: new Map() };
  if (actor?.type === "board" && actor.source === "session" && actor.userId && typeof actor.isInstanceAdmin === "boolean") {
    scope.entries.set(`admin:${actor.userId}`, { value: Promise.resolve(actor.isInstanceAdmin), readAt: Date.now() });
  }
  closeWhenResponseStarts(res, () => {
    scope.open = false;
    scope.entries.clear();
    clearSeed();
  });
  reads.run(scope, next);
};

export function readOncePerRequest<T>(key: string, read: () => Promise<T>): Promise<T> {
  const scope = reads.getStore();
  if (!scope?.open) return read();
  const now = Date.now();
  const cached = scope.entries.get(key);
  if (cached && now - cached.readAt <= AUTHORIZATION_READ_MAX_AGE_MS) return cached.value as Promise<T>;
  const entry = { value: read() as Promise<unknown>, readAt: now };
  scope.entries.set(key, entry);
  entry.value.catch(() => {
    if (scope.entries.get(key) === entry) scope.entries.delete(key);
  });
  return entry.value as Promise<T>;
}

/**
 * Request-scoped active team IDs for a user or agent in a company.
 * Intentionally never cached across requests so membership removal revokes
 * team-private access immediately on the next request.
 */
export function getActorTeamIds(
  db: Pick<Db, "select">,
  companyId: string,
  subjectType: "user" | "agent",
  subjectId: string,
): Promise<string[]> {
  return readOncePerRequest(
    `actor-teams:${companyId}:${subjectType}:${subjectId}`,
    async () => {
      const rows = await db
        .select({ teamId: teamMembers.teamId })
        .from(teamMembers)
        .innerJoin(
          teams,
          and(eq(teams.id, teamMembers.teamId), eq(teams.companyId, teamMembers.companyId)),
        )
        .where(
          and(
            eq(teamMembers.companyId, companyId),
            eq(teamMembers.subjectType, subjectType),
            eq(teamMembers.subjectId, subjectId),
            isNull(teams.archivedAt),
          ),
        );
      return rows.map((row) => row.teamId);
    },
  );
}

/**
 * Sargable EXISTS predicate checking whether a principal belongs to an active
 * (non-archived) team. Targets `team_members_subject_lookup_idx`
 * `(company_id, subject_type, subject_id, team_id)`.
 */
export function actorHasTeamMembershipSql(input: {
  companyIdColumn: SQL | AnyPgColumn;
  teamIdColumn: SQL | AnyPgColumn;
  subjectType: "user" | "agent";
  subjectId: string | AnyPgColumn;
}): SQL<boolean> {
  return sql<boolean>`exists (
    select 1
    from ${teamMembers} tm
    inner join ${teams} t
      on t.id = tm.team_id
      and t.company_id = tm.company_id
    where tm.company_id = ${input.companyIdColumn}
      and tm.subject_type = ${input.subjectType}
      and tm.subject_id = ${input.subjectId}
      and tm.team_id = ${input.teamIdColumn}
      and t.archived_at is null
  )`;
}

export function resolveActorResponsibleUserIds(actor: {
  type?: string;
  onBehalfOfUserId?: string | null;
  authorizingUserId?: string | null;
}): string[] {
  if (actor.type !== "agent") return [];
  return [
    ...new Set(
      [actor.onBehalfOfUserId, actor.authorizingUserId].filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      ),
    ),
  ];
}

/**
 * Returns active team IDs shared by the actor and (for agent requests acting
 * on behalf of a person) every responsible/authorizing user. Prevents a
 * confused-deputy agent from reading or mutating team resources its
 * responsible user cannot access.
 */
export async function getEffectiveActorTeamIds(
  db: Pick<Db, "select">,
  companyId: string,
  actor: {
    type?: string;
    userId?: string | null;
    agentId?: string | null;
    onBehalfOfUserId?: string | null;
    authorizingUserId?: string | null;
  },
): Promise<string[]> {
  if (actor.type === "board" && actor.userId) {
    return getActorTeamIds(db, companyId, "user", actor.userId);
  }
  if (actor.type === "agent" && actor.agentId) {
    const responsibleUserIds = resolveActorResponsibleUserIds(actor);
    const [agentTeams, ...userTeamLists] = await Promise.all([
      getActorTeamIds(db, companyId, "agent", actor.agentId),
      ...responsibleUserIds.map((uid) => getActorTeamIds(db, companyId, "user", uid)),
    ]);
    if (userTeamLists.length === 0) return agentTeams;
    return agentTeams.filter((teamId) => userTeamLists.every((uTeams) => uTeams.includes(teamId)));
  }
  return [];
}

/**
 * Converts a text expression to uuid when it matches canonical UUID syntax,
 * returning null otherwise so indexed uuid columns never need `::text` casts.
 */
export function safeUuidTextSql(expr: SQL): SQL {
  return sql`case when (${expr}) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (${expr})::uuid else null end`;
}

/**
 * Convenience predicate for matching a team_id column against pre-fetched
 * request-scoped team IDs from `getActorTeamIds`.
 */
export function safeTeamUuidSql(expr: SQL): SQL {
  return sql`(case when octet_length(${expr}) = 36 and (${expr} collate "C") like '________-____-____-____-____________' and translate(lower(${expr}), '0123456789abcdef', '') = '----' then (${expr})::uuid else null end)`;
}

export function actorInTeamIdsSql(
  teamIdColumn: AnyPgColumn,
  teamIds: readonly string[],
): SQL<boolean> {
  if (teamIds.length === 0) return sql<boolean>`false`;
  return inArray(teamIdColumn, [...teamIds]) as SQL<boolean>;
}
