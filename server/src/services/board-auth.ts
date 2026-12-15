import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, ne, or, sql, type Placeholder } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  agentApiKeys,
  agents,
  authUsers,
  boardApiKeys,
  cliAuthChallenges,
  companies,
  companyMemberships,
  instanceUserRoles,
} from "@paperclipai/db";
import {
  AGENT_ROLES,
  deriveAgentUrlKey,
  type AgentRole,
  type ClientScopes,
} from "@paperclipai/shared";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { createHeadlessAgentInTransaction } from "./agent-lifecycle.js";
import { authorizationService } from "./authorization.js";
import { logger } from "../middleware/logger.js";
import { preparedStatement } from "./prepared-statements.js";
import {
  isDatabaseTransaction,
  readCachedActiveUserCompanyMemberships,
  readCachedInstanceAdmin,
} from "./membership-read-cache.js";

export const BOARD_API_KEY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const CLI_AUTH_CHALLENGE_TTL_MS = 10 * 60 * 1000;
const BOARD_API_KEY_TOUCH_DEBOUNCE_MS = 60_000;
const BOARD_API_KEY_TOUCH_CACHE_MAX = 1_000;
const BOARD_KEY_AUTH_CACHE_DEFAULT_TTL_MS = 5_000;
const BOARD_KEY_AUTH_CACHE_MAX = 2_000;

type Bound<Value> = Value | Placeholder;

export type AuthenticatedBoardApiKey = {
  key: {
    id: string;
    userId: string;
    companyId: string | null;
    lockedProfile: string | null;
    scopes: ClientScopes | null;
    expiresAt: Date | null;
    revokedAt: Date | null;
  };
  access: {
    user: { id: string; name: string | null; email: string | null };
    companyIds: string[];
    memberships: Array<{ companyId: string; membershipRole: string | null; status: string }>;
    isInstanceAdmin: boolean;
  };
};

type BoardKeyAuthCacheEntry = {
  value: AuthenticatedBoardApiKey;
  expiresAt: number;
};

type BoardKeyAuthInFlightEntry = {
  generation: number;
  promise: Promise<AuthenticatedBoardApiKey | null>;
};

type BoardKeyAuthCacheStore = {
  hooked: boolean;
  generation: number;
  entries: Map<string, BoardKeyAuthCacheEntry>;
  inFlight: Map<string, BoardKeyAuthInFlightEntry>;
};

type BoardKeyMutationTarget = {
  insert?: (table: unknown, ...rest: unknown[]) => unknown;
  update?: (table: unknown, ...rest: unknown[]) => unknown;
  delete?: (table: unknown, ...rest: unknown[]) => unknown;
  transaction?: (callback: (tx: unknown) => unknown, ...rest: unknown[]) => unknown;
};

const boardKeyAuthCaches = new WeakMap<object, BoardKeyAuthCacheStore>();
const boardKeyTouchInProgress = new AsyncLocalStorage<boolean>();

function boardKeyAuthCacheTtlMs(): number {
  const raw = process.env.PAPERCLIP_MEMBERSHIP_READ_CACHE_TTL_MS?.trim();
  if (!raw) return BOARD_KEY_AUTH_CACHE_DEFAULT_TTL_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : BOARD_KEY_AUTH_CACHE_DEFAULT_TTL_MS;
}

function isBoardKeyAuthInvalidatingTable(table: unknown): boolean {
  return (
    table === boardApiKeys ||
    table === companyMemberships ||
    table === instanceUserRoles ||
    table === authUsers
  );
}

function clearBoardKeyAuthCacheStore(store: BoardKeyAuthCacheStore): void {
  store.generation += 1;
  store.entries.clear();
  store.inFlight.clear();
}

export function invalidateBoardKeyAuthCache(db: object): void {
  if (!db || typeof db !== "object" || isDatabaseTransaction(db)) return;
  const store = boardKeyAuthCaches.get(db);
  if (!store) return;
  clearBoardKeyAuthCacheStore(store);
}

function hookBoardKeyThenable(builder: unknown, onSettled: () => void): void {
  if (!builder || typeof builder !== "object") return;
  const target = builder as { then?: (...args: unknown[]) => unknown };
  if (typeof target.then !== "function") return;
  const origThen = target.then;
  Object.defineProperty(target, "then", {
    configurable: true,
    writable: true,
    value(this: unknown, onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
      return origThen.call(
        this,
        (value: unknown) => {
          onSettled();
          return onFulfilled ? onFulfilled(value) : value;
        },
        (err: unknown) => {
          onSettled();
          if (onRejected) return onRejected(err);
          throw err;
        },
      );
    },
  });
}

function hookBoardKeyBuilder(
  method: "insert" | "update" | "delete",
  builder: unknown,
  onSettled: () => void,
): unknown {
  if (!builder || typeof builder !== "object") return builder;
  if (method === "delete") {
    hookBoardKeyThenable(builder, onSettled);
    return builder;
  }
  const chainMethod = method === "insert" ? "values" : "set";
  const target = builder as Record<string, ((...args: unknown[]) => unknown) | undefined>;
  const origChain = target[chainMethod];
  if (typeof origChain === "function") {
    Object.defineProperty(target, chainMethod, {
      configurable: true,
      writable: true,
      value(this: unknown, ...args: unknown[]) {
        const next = origChain.apply(this, args);
        hookBoardKeyThenable(next, onSettled);
        return next;
      },
    });
  } else {
    hookBoardKeyThenable(builder, onSettled);
  }
  return builder;
}

function installBoardKeyMutationHooks(db: object, store: BoardKeyAuthCacheStore): void {
  if (store.hooked || !Object.isExtensible(db)) return;
  store.hooked = true;
  const target = db as BoardKeyMutationTarget;

  for (const method of ["insert", "update", "delete"] as const) {
    const orig = target[method];
    if (typeof orig !== "function") continue;
    const bound = orig.bind(db);
    try {
      Object.defineProperty(target, method, {
        configurable: true,
        writable: true,
        value(table: unknown, ...rest: unknown[]) {
          const builder = bound(table, ...rest);
          if (!isBoardKeyAuthInvalidatingTable(table)) return builder;
          if (table === boardApiKeys && method === "update" && boardKeyTouchInProgress.getStore() === true) {
            return builder;
          }
          clearBoardKeyAuthCacheStore(store);
          return hookBoardKeyBuilder(method, builder, () => clearBoardKeyAuthCacheStore(store));
        },
      });
    } catch {
      return;
    }
  }

  const origTransaction = target.transaction;
  if (typeof origTransaction === "function") {
    const boundTransaction = origTransaction.bind(db);
    try {
      Object.defineProperty(target, "transaction", {
        configurable: true,
        writable: true,
        value(callback: (tx: unknown) => unknown, ...rest: unknown[]) {
          let touched = false;
          const wrapTx = (tx: unknown): unknown => {
            if (!tx || typeof tx !== "object" || !Object.isExtensible(tx)) return tx;
            const txTarget = tx as BoardKeyMutationTarget;
            for (const method of ["insert", "update", "delete"] as const) {
              const origTxMethod = txTarget[method];
              if (typeof origTxMethod !== "function") continue;
              const boundTxMethod = origTxMethod.bind(tx);
              try {
                Object.defineProperty(txTarget, method, {
                  configurable: true,
                  writable: true,
                  value(table: unknown, ...args: unknown[]) {
                    if (isBoardKeyAuthInvalidatingTable(table)) {
                      touched = true;
                    }
                    return boundTxMethod(table, ...args);
                  },
                });
              } catch {
                break;
              }
            }
            const origNestedTx = txTarget.transaction;
            if (typeof origNestedTx === "function") {
              const boundNestedTx = origNestedTx.bind(tx);
              try {
                Object.defineProperty(txTarget, "transaction", {
                  configurable: true,
                  writable: true,
                  value(nestedCallback: (nestedTx: unknown) => unknown, ...nestedRest: unknown[]) {
                    return boundNestedTx((nestedTx) => nestedCallback(wrapTx(nestedTx)), ...nestedRest);
                  },
                });
              } catch {
                return tx;
              }
            }
            return tx;
          };

          const flush = () => {
            if (touched) clearBoardKeyAuthCacheStore(store);
          };

          const result = boundTransaction((tx) => callback(wrapTx(tx)), ...rest);
          return Promise.resolve(result).then(
            (resolved) => {
              flush();
              return resolved;
            },
            (error) => {
              flush();
              throw error;
            },
          );
        },
      });
    } catch {
      return;
    }
  }
}

function getBoardKeyAuthCacheStore(db: object): BoardKeyAuthCacheStore {
  let store = boardKeyAuthCaches.get(db);
  if (!store) {
    store = {
      hooked: false,
      generation: 0,
      entries: new Map(),
      inFlight: new Map(),
    };
    boardKeyAuthCaches.set(db, store);
    installBoardKeyMutationHooks(db, store);
  }
  return store;
}

function pruneBoardKeyAuthCache(store: BoardKeyAuthCacheStore, now: number): void {
  if (store.entries.size < BOARD_KEY_AUTH_CACHE_MAX) return;
  for (const [key, entry] of store.entries) {
    if (entry.expiresAt <= now) store.entries.delete(key);
  }
  while (store.entries.size >= BOARD_KEY_AUTH_CACHE_MAX) {
    const oldestKey = store.entries.keys().next().value;
    if (oldestKey === undefined) break;
    store.entries.delete(oldestKey);
  }
}

export function boardApiKeyAuthenticationQuery(db: Db, keyHash: Bound<string>) {
  return db
    .select({
      id: boardApiKeys.id,
      userId: boardApiKeys.userId,
      companyId: boardApiKeys.companyId,
      lockedProfile: boardApiKeys.lockedProfile,
      scopes: boardApiKeys.scopes,
      expiresAt: boardApiKeys.expiresAt,
      revokedAt: boardApiKeys.revokedAt,
      user: sql<{ id: string; name: string | null; email: string | null } | null>`(select jsonb_build_object('id', ${authUsers.id}, 'name', ${authUsers.name}, 'email', ${authUsers.email}) from ${authUsers} where ${authUsers.id} = ${boardApiKeys.userId})`,
      isInstanceAdmin: sql<boolean>`exists (select 1 from ${instanceUserRoles} where ${instanceUserRoles.userId} = ${boardApiKeys.userId} and ${instanceUserRoles.role} = 'instance_admin')`,
      memberships: sql<Array<{ companyId: string; membershipRole: string | null; status: string }> | null>`(select coalesce(jsonb_agg(jsonb_build_object('companyId', ${companyMemberships.companyId}, 'membershipRole', ${companyMemberships.membershipRole}, 'status', ${companyMemberships.status})), '[]'::jsonb) from ${companyMemberships} where ${companyMemberships.principalType} = 'user' and ${companyMemberships.principalId} = ${boardApiKeys.userId} and ${companyMemberships.status} = 'active')`,
    })
    .from(boardApiKeys)
    .where(and(eq(boardApiKeys.keyHash, keyHash), isNull(boardApiKeys.revokedAt)));
}

const boardApiKeyAuthenticationStatement = preparedStatement((db) =>
  boardApiKeyAuthenticationQuery(db, sql.placeholder("keyHash")).prepare("board_api_key_authentication"),
);

export type CliAuthChallengeStatus = "pending" | "approved" | "cancelled" | "expired";

export function hashBearerToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function tokenHashesMatch(left: string, right: string) {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

export function createBoardApiToken() {
  return `pcp_board_${randomBytes(24).toString("hex")}`;
}

export function createAgentApiToken() {
  return `pcp_${randomBytes(24).toString("hex")}`;
}

export function createCliAuthSecret() {
  return `pcp_cli_auth_${randomBytes(24).toString("hex")}`;
}

function normalizeAgentRole(rawRole?: string | null): AgentRole {
  const candidate = rawRole?.trim().toLowerCase() ?? "";
  if ((AGENT_ROLES as readonly string[]).includes(candidate)) {
    return candidate as AgentRole;
  }
  return "general";
}

export function boardApiKeyExpiresAt(nowMs: number = Date.now()) {
  return new Date(nowMs + BOARD_API_KEY_TTL_MS);
}

export function cliAuthChallengeExpiresAt(nowMs: number = Date.now()) {
  return new Date(nowMs + CLI_AUTH_CHALLENGE_TTL_MS);
}

function challengeStatusForRow(row: typeof cliAuthChallenges.$inferSelect): CliAuthChallengeStatus {
  if (row.cancelledAt) return "cancelled";
  if (row.expiresAt.getTime() <= Date.now()) return "expired";
  if (
    row.approvedAt &&
    (row.challengeKind === "agent_key" ? Boolean(row.approvedAgentId) : Boolean(row.boardApiKeyId))
  ) {
    return "approved";
  }
  return "pending";
}

export function boardAuthService(db: Db) {
  const touchedBoardApiKeys = new Map<string, { completedAt: number | null; inFlight: Promise<void> | null }>();

  function pruneTouchedBoardApiKeys(nowMs: number) {
    for (const [id, entry] of touchedBoardApiKeys) {
      if (!entry.inFlight && entry.completedAt !== null && entry.completedAt <= nowMs - BOARD_API_KEY_TOUCH_DEBOUNCE_MS) {
        touchedBoardApiKeys.delete(id);
      }
    }
    while (touchedBoardApiKeys.size > BOARD_API_KEY_TOUCH_CACHE_MAX) {
      const oldestId = touchedBoardApiKeys.keys().next().value;
      if (!oldestId) break;
      touchedBoardApiKeys.delete(oldestId);
    }
  }
  async function resolveBoardAccess(userId: string, authorityDb: Pick<Db, "select"> = db) {
    const [user, memberships, isInstanceAdmin] = await Promise.all([
      authorityDb
        .select({
          id: authUsers.id,
          name: authUsers.name,
          email: authUsers.email,
        })
        .from(authUsers)
        .where(eq(authUsers.id, userId))
        .then((rows) => rows[0] ?? null),
      readCachedActiveUserCompanyMemberships(authorityDb, userId, () =>
        authorityDb
          .select({
            companyId: companyMemberships.companyId,
            membershipRole: companyMemberships.membershipRole,
            status: companyMemberships.status,
          })
          .from(companyMemberships)
          .where(
            and(
              eq(companyMemberships.principalType, "user"),
              eq(companyMemberships.principalId, userId),
              eq(companyMemberships.status, "active"),
            ),
          )
          .then((rows) => rows),
      ),
      readCachedInstanceAdmin(authorityDb, userId, () =>
        authorityDb
          .select({ id: instanceUserRoles.id })
          .from(instanceUserRoles)
          .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")))
          .then((rows) => rows.length > 0),
      ),
    ]);

    return {
      user,
      companyIds: memberships.map((row) => row.companyId),
      memberships,
      isInstanceAdmin,
    };
  }

  async function activityCompanyIdsForAccess(
    access: Awaited<ReturnType<typeof resolveBoardAccess>>,
    requestedCompanyId: string | null | undefined,
    authorityDb: Pick<Db, "select"> = db,
  ) {
    const companyIds = new Set(access.companyIds);
    const requested = requestedCompanyId?.trim();
    if (requested && (access.isInstanceAdmin || access.companyIds.includes(requested))) companyIds.add(requested);
    if (companyIds.size === 0 && access.isInstanceAdmin) {
      const allCompanyIds = await authorityDb.select({ id: companies.id }).from(companies);
      for (const company of allCompanyIds) companyIds.add(company.id);
    }
    return Array.from(companyIds);
  }

  async function resolveBoardActivityCompanyIds(input: {
    userId: string;
    requestedCompanyId?: string | null;
    boardApiKeyId?: string | null;
  }) {
    return activityCompanyIdsForAccess(await resolveBoardAccess(input.userId), input.requestedCompanyId);
  }

  async function findBoardApiKeyByToken(token: string) {
    const tokenHash = hashBearerToken(token);
    const now = new Date();
    return db
      .select()
      .from(boardApiKeys)
      .where(
        and(
          eq(boardApiKeys.keyHash, tokenHash),
          isNull(boardApiKeys.revokedAt),
        ),
      )
      .then((rows) => rows.find((row) => !row.expiresAt || row.expiresAt.getTime() > now.getTime()) ?? null);
  }

  async function loadAuthenticatedBoardApiKey(tokenHash: string): Promise<{
    result: AuthenticatedBoardApiKey | null;
    cacheable: boolean;
  }> {
    const nowMs = Date.now();
    const rows = await boardApiKeyAuthenticationStatement(db).execute({ keyHash: tokenHash });
    const row = rows.find((candidate) => !candidate.expiresAt || candidate.expiresAt.getTime() > nowMs) ?? null;
    if (!row) return { result: null, cacheable: false };

    if (row.user === undefined) {
      const access = await resolveBoardAccess(row.userId);
      if (!access.user) return { result: null, cacheable: false };
      return {
        result: {
          key: {
            id: row.id,
            userId: row.userId,
            companyId: row.companyId ?? null,
            lockedProfile: row.lockedProfile ?? null,
            scopes: row.scopes ?? null,
            expiresAt: row.expiresAt ?? null,
            revokedAt: row.revokedAt ?? null,
          },
          access: {
            user: access.user,
            companyIds: access.companyIds,
            memberships: access.memberships,
            isInstanceAdmin: access.isInstanceAdmin,
          },
        },
        cacheable: false,
      };
    }

    if (!row.user) return { result: null, cacheable: false };
    const memberships = Array.isArray(row.memberships) ? row.memberships : [];
    return {
      result: {
        key: {
          id: row.id,
          userId: row.userId,
          companyId: row.companyId ?? null,
          lockedProfile: row.lockedProfile ?? null,
          scopes: row.scopes ?? null,
          expiresAt: row.expiresAt ?? null,
          revokedAt: row.revokedAt ?? null,
        },
        access: {
          user: row.user,
          companyIds: memberships.map((entry) => entry.companyId),
          memberships,
          isInstanceAdmin: Boolean(row.isInstanceAdmin),
        },
      },
      cacheable: true,
    };
  }

  async function authenticateBoardApiKey(token: string): Promise<AuthenticatedBoardApiKey | null> {
    const tokenHash = hashBearerToken(token);
    const ttlMs = boardKeyAuthCacheTtlMs();
    if (!db || typeof db !== "object" || isDatabaseTransaction(db) || ttlMs <= 0) {
      return (await loadAuthenticatedBoardApiKey(tokenHash)).result;
    }

    const store = getBoardKeyAuthCacheStore(db);
    const now = Date.now();
    const cached = store.entries.get(tokenHash);
    if (cached) {
      if (cached.expiresAt > now) {
        const keyExpiry = cached.value.key.expiresAt;
        if (!keyExpiry || keyExpiry.getTime() > now) {
          return cached.value;
        }
        store.entries.delete(tokenHash);
        return null;
      }
      store.entries.delete(tokenHash);
    }

    const pending = store.inFlight.get(tokenHash);
    if (pending && pending.generation === store.generation) {
      return pending.promise;
    }

    const startGeneration = store.generation;
    const promise = loadAuthenticatedBoardApiKey(tokenHash).then(
      ({ result, cacheable }) => {
        if (store.inFlight.get(tokenHash)?.promise === promise) {
          store.inFlight.delete(tokenHash);
        }
        if (result && cacheable && store.generation === startGeneration) {
          const writeTime = Date.now();
          const keyExpiry = result.key.expiresAt?.getTime();
          const entryExpiresAt = keyExpiry !== undefined ? Math.min(writeTime + ttlMs, keyExpiry) : writeTime + ttlMs;
          if (entryExpiresAt > writeTime) {
            pruneBoardKeyAuthCache(store, writeTime);
            store.entries.set(tokenHash, { value: result, expiresAt: entryExpiresAt });
          }
        }
        return result;
      },
      (error) => {
        if (store.inFlight.get(tokenHash)?.promise === promise) {
          store.inFlight.delete(tokenHash);
        }
        throw error;
      },
    );

    store.inFlight.set(tokenHash, { generation: startGeneration, promise });
    return promise;
  }

  async function touchBoardApiKey(id: string) {
    const nowMs = Date.now();
    pruneTouchedBoardApiKeys(nowMs);
    const cached = touchedBoardApiKeys.get(id);
    if (cached?.inFlight) return cached.inFlight;
    if (cached?.completedAt !== null && cached?.completedAt !== undefined
      && cached.completedAt > nowMs - BOARD_API_KEY_TOUCH_DEBOUNCE_MS) return;

    const inFlight = boardKeyTouchInProgress.run(true, () =>
      db
        .update(boardApiKeys)
        .set({ lastUsedAt: new Date() })
        .where(eq(boardApiKeys.id, id)),
    )
      .then(() => {
        touchedBoardApiKeys.delete(id);
        touchedBoardApiKeys.set(id, { completedAt: Date.now(), inFlight: null });
        pruneTouchedBoardApiKeys(Date.now());
      })
      .catch((error) => {
        if (touchedBoardApiKeys.get(id)?.inFlight === inFlight) touchedBoardApiKeys.delete(id);
        throw error;
      });
    touchedBoardApiKeys.set(id, { completedAt: null, inFlight });
    return inFlight;
  }

  async function revokeBoardApiKey(id: string, input: {
    userId: string;
    revokedVia: "cli_auth_logout" | "board_api_key_lifecycle";
  }) {
    const publications: ActivityPublication[] = [];
    const result = await db.transaction(async tx => {
      await tx.execute(sql`select ${boardApiKeys.id} from ${boardApiKeys}
        where ${boardApiKeys.id} = ${id} and ${boardApiKeys.userId} = ${input.userId} for update`);
      const [key] = await tx.select().from(boardApiKeys).where(and(eq(boardApiKeys.id, id), eq(boardApiKeys.userId, input.userId)));
      if (!key || key.revokedAt) return null;
      const access = await resolveBoardAccess(key.userId, tx);
      const companyIds = new Set(await activityCompanyIdsForAccess(access, null, tx));
      const created = await tx.select({ companyId: activityLog.companyId }).from(activityLog)
        .innerJoin(companies, eq(companies.id, activityLog.companyId))
        .where(and(eq(activityLog.actorType, "user"), eq(activityLog.actorId, key.userId),
          eq(activityLog.responsibleUserId, key.userId), eq(activityLog.entityType, "user"), eq(activityLog.entityId, key.userId),
          eq(activityLog.action, "board_api_key.created"), sql`${activityLog.details}->>'boardApiKeyId' = ${key.id}`));
      for (const row of created) companyIds.add(row.companyId);
      const approved = await tx.select({ companyId: cliAuthChallenges.requestedCompanyId }).from(cliAuthChallenges)
        .innerJoin(companies, eq(companies.id, cliAuthChallenges.requestedCompanyId))
        .where(and(eq(cliAuthChallenges.boardApiKeyId, key.id), eq(cliAuthChallenges.approvedByUserId, key.userId),
          sql`${cliAuthChallenges.approvedAt} is not null`));
      for (const row of approved) if (row.companyId) companyIds.add(row.companyId);
      const now = new Date();
      const [revoked] = await tx.update(boardApiKeys).set({ revokedAt: now, lastUsedAt: now })
        .where(and(eq(boardApiKeys.id, key.id), eq(boardApiKeys.userId, input.userId), isNull(boardApiKeys.revokedAt))).returning();
      if (!revoked) return null;
      for (const companyId of companyIds) {
        await logActivity(tx as unknown as Db, {
          companyId, actorType: "user", actorId: key.userId, action: "board_api_key.revoked", entityType: "user", entityId: key.userId,
          details: { boardApiKeyId: key.id, revokedVia: input.revokedVia,
            ...(input.revokedVia === "board_api_key_lifecycle" ? { name: key.name } : {}) },
        }, publications);
      }
      return revoked;
    });
    if (result) {
      invalidateBoardKeyAuthCache(db);
    }
    for (const publication of publications) {
      try { publishActivity(publication); }
      catch (err) { logger.warn({ err }, "Failed to publish committed Board key revocation activity"); }
    }
    return result;
  }

  async function createNamedBoardApiKey(input: {
    userId: string;
    name: string;
    expiresAt?: Date | null;
    companyId?: string | null;
    lockedProfile?: string | null;
    scopes?: ClientScopes | null;
  }) {
    const token = createBoardApiToken();
    const created = await db
      .insert(boardApiKeys)
      .values({
        userId: input.userId,
        companyId: input.companyId ?? null,
        lockedProfile: input.lockedProfile?.trim() || null,
        scopes: input.scopes ?? null,
        name: input.name.trim(),
        keyHash: hashBearerToken(token),
        expiresAt: input.expiresAt === undefined ? boardApiKeyExpiresAt() : input.expiresAt,
      })
      .returning()
      .then((rows) => rows[0]);

    return {
      id: created.id,
      companyId: created.companyId,
      lockedProfile: created.lockedProfile,
      scopes: created.scopes,
      name: created.name,
      token,
      createdAt: created.createdAt,
      lastUsedAt: created.lastUsedAt,
      revokedAt: created.revokedAt,
      expiresAt: created.expiresAt,
    };
  }

  async function listBoardApiKeys(
    userId: string,
    opts: { includeInactive?: boolean } = {},
  ) {
    const conditions = [eq(boardApiKeys.userId, userId)];
    if (!opts.includeInactive) {
      const activeExpirationCondition = or(
        isNull(boardApiKeys.expiresAt),
        gt(boardApiKeys.expiresAt, new Date()),
      );
      conditions.push(
        isNull(boardApiKeys.revokedAt),
      );
      if (activeExpirationCondition) conditions.push(activeExpirationCondition);
    }
    return db
      .select({
        id: boardApiKeys.id,
        name: boardApiKeys.name,
        createdAt: boardApiKeys.createdAt,
        lastUsedAt: boardApiKeys.lastUsedAt,
        revokedAt: boardApiKeys.revokedAt,
        expiresAt: boardApiKeys.expiresAt,
      })
      .from(boardApiKeys)
      .where(and(...conditions))
      .orderBy(sql`${boardApiKeys.createdAt} desc`);
  }

  async function getBoardApiKeyForUser(keyId: string, userId: string) {
    return db
      .select({
        id: boardApiKeys.id,
        userId: boardApiKeys.userId,
        name: boardApiKeys.name,
        createdAt: boardApiKeys.createdAt,
        lastUsedAt: boardApiKeys.lastUsedAt,
        revokedAt: boardApiKeys.revokedAt,
        expiresAt: boardApiKeys.expiresAt,
      })
      .from(boardApiKeys)
      .where(and(eq(boardApiKeys.id, keyId), eq(boardApiKeys.userId, userId)))
      .then((rows) => rows[0] ?? null);
  }

  async function createCliAuthChallenge(input: {
    command: string;
    clientName?: string | null;
    requestedAccess: "board" | "instance_admin_required";
    requestedCompanyId?: string | null;
    challengeKind?: "board" | "agent_key";
    agentName?: string | null;
    agentRole?: string | null;
  }) {
    const challengeKind = input.challengeKind === "agent_key" ? "agent_key" : "board";
    const requestedAgentName = input.agentName?.trim() || null;
    if (challengeKind === "agent_key" && !requestedAgentName) {
      throw badRequest("agentName is required when challengeKind is 'agent_key'");
    }
    const requestedAgentRole =
      challengeKind === "agent_key" ? input.agentRole?.trim() || "general" : null;

    const challengeSecret = createCliAuthSecret();
    const pendingBoardToken =
      challengeKind === "agent_key" ? createAgentApiToken() : createBoardApiToken();
    const expiresAt = cliAuthChallengeExpiresAt();
    const labelBase = input.clientName?.trim() || "paperclipai cli";
    const pendingKeyName =
      challengeKind === "agent_key"
        ? `${labelBase} (@${requestedAgentName})`
        : input.requestedAccess === "instance_admin_required"
          ? `${labelBase} (instance admin)`
          : `${labelBase} (board)`;

    const created = await db
      .insert(cliAuthChallenges)
      .values({
        secretHash: hashBearerToken(challengeSecret),
        command: input.command.trim(),
        clientName: input.clientName?.trim() || null,
        requestedAccess: input.requestedAccess,
        challengeKind,
        requestedAgentName,
        requestedAgentRole,
        requestedCompanyId: input.requestedCompanyId?.trim() || null,
        pendingKeyHash: hashBearerToken(pendingBoardToken),
        pendingKeyName,
        expiresAt,
      })
      .returning()
      .then((rows) => rows[0]);

    return {
      challenge: created,
      challengeSecret,
      pendingBoardToken,
    };
  }

  async function getCliAuthChallenge(id: string) {
    return db
      .select()
      .from(cliAuthChallenges)
      .where(eq(cliAuthChallenges.id, id))
      .then((rows) => rows[0] ?? null);
  }

  async function getCliAuthChallengeBySecret(id: string, token: string) {
    const challenge = await getCliAuthChallenge(id);
    if (!challenge) return null;
    if (!tokenHashesMatch(challenge.secretHash, hashBearerToken(token))) return null;
    return challenge;
  }

  async function describeCliAuthChallenge(id: string, token: string, options: { viewerUserId?: string } = {}) {
    const challenge = await getCliAuthChallengeBySecret(id, token);
    if (!challenge) return null;

    const access = options.viewerUserId ? await resolveBoardAccess(options.viewerUserId) : null;
    const canReadCompany = challenge.requestedCompanyId && access
      && (access.isInstanceAdmin || access.companyIds.includes(challenge.requestedCompanyId));
    const company = canReadCompany
      ? await db.select({ name: companies.name }).from(companies)
          .where(eq(companies.id, challenge.requestedCompanyId!)).then(rows => rows[0] ?? null)
      : null;

    const status = challengeStatusForRow(challenge);
    return {
      id: challenge.id,
      status,
      command: challenge.command,
      clientName: challenge.clientName ?? null,
      requestedAccess: challenge.requestedAccess as "board" | "instance_admin_required",
      challengeKind: (challenge.challengeKind ?? "board") as "board" | "agent_key",
      requestedAgentName: challenge.requestedAgentName ?? null,
      requestedAgentRole: challenge.requestedAgentRole ?? null,
      requestedCompanyId: challenge.requestedCompanyId ?? null,
      requestedCompanyName: company?.name ?? null,
      ...(challenge.challengeKind === "agent_key" && status === "approved"
        ? {
            agentId: challenge.approvedAgentId ?? null,
            companyId: challenge.requestedCompanyId ?? null,
          }
        : {}),
      approvedAt: challenge.approvedAt?.toISOString() ?? null,
      cancelledAt: challenge.cancelledAt?.toISOString() ?? null,
      expiresAt: challenge.expiresAt.toISOString(),
      approvedByUser: null,
    };
  }

  async function approveCliAuthChallenge(id: string, token: string, userId: string) {
    const publications: ActivityPublication[] = [];
    const result = await db.transaction(async (tx) => {
      await tx.execute(
        sql`select ${cliAuthChallenges.id} from ${cliAuthChallenges} where ${cliAuthChallenges.id} = ${id} for update`,
      );

      const challenge = await tx
        .select()
        .from(cliAuthChallenges)
        .where(eq(cliAuthChallenges.id, id))
        .then((rows) => rows[0] ?? null);
      if (!challenge || !tokenHashesMatch(challenge.secretHash, hashBearerToken(token))) {
        throw notFound("CLI auth challenge not found");
      }

      const status = challengeStatusForRow(challenge);
      if (status === "expired") return { status, challenge };
      if (status === "cancelled") return { status, challenge };

      if (status === "approved") {
        if (challenge.approvedByUserId !== userId) {
          throw conflict("CLI auth challenge was approved by another user");
        }
        return { status, challenge, created: false };
      }

      const access = await resolveBoardAccess(userId, tx);
      if (!access.user) throw forbidden("User required");
      if (challenge.requestedCompanyId && !access.isInstanceAdmin
        && !access.companyIds.includes(challenge.requestedCompanyId)) {
        throw forbidden("Access to the requested organization is required");
      }

      if (challenge.requestedAccess === "instance_admin_required" && !access.isInstanceAdmin) {
        throw forbidden("Instance admin required");
      }

      if (challenge.challengeKind === "agent_key") {
        const requestedName = challenge.requestedAgentName?.trim();
        if (!requestedName) {
          throw badRequest("Agent name is missing on agent_key challenge");
        }

        let targetCompanyId = challenge.requestedCompanyId;
        if (!targetCompanyId) {
          const candidateCompanies =
            access.companyIds.length > 0
              ? await tx
                  .select({ id: companies.id })
                  .from(companies)
                  .where(
                    and(
                      inArray(companies.id, access.companyIds),
                      eq(companies.status, "active"),
                    ),
                  )
                  .orderBy(asc(companies.createdAt))
                  .limit(1)
              : access.isInstanceAdmin
                ? await tx
                    .select({ id: companies.id })
                    .from(companies)
                    .where(eq(companies.status, "active"))
                    .orderBy(asc(companies.createdAt))
                    .limit(1)
                : [];
          targetCompanyId = candidateCompanies[0]?.id ?? null;
        }
        if (!targetCompanyId) {
          throw notFound("No accessible active company found for agent approval");
        }

        const [targetCompany] = await tx
          .select({
            id: companies.id,
            requireBoardApprovalForNewAgents: companies.requireBoardApprovalForNewAgents,
          })
          .from(companies)
          .where(eq(companies.id, targetCompanyId))
          .limit(1);
        if (!targetCompany) {
          throw notFound("Company not found");
        }

        const authActor = {
          type: "board" as const,
          userId,
          isInstanceAdmin: access.isInstanceAdmin,
          companyIds: access.companyIds,
          memberships: access.memberships,
          source: "session" as const,
        };
        const authz = authorizationService(tx as unknown as Db);
        const createDecision = await authz.decide({
          actor: authActor,
          action: "agents:create",
          resource: { type: "company", companyId: targetCompanyId },
        });
        if (!createDecision.allowed) {
          throw forbidden(
            createDecision.explanation ?? "Missing permission: agents:create",
            { code: "forbidden", reason: createDecision.reason },
          );
        }

        const existingCompanyAgents = await tx
          .select()
          .from(agents)
          .where(
            and(
              eq(agents.companyId, targetCompanyId),
              ne(agents.status, "terminated"),
            ),
          );
        const lowerTarget = requestedName.toLowerCase();
        let agent = existingCompanyAgents.find(
          (row) =>
            row.name.trim().toLowerCase() === lowerTarget ||
            deriveAgentUrlKey(row.name, row.id).toLowerCase() === lowerTarget,
        );

        if (agent) {
          if (agent.status === "pending_approval") {
            throw conflict(
              "Agent is pending board approval and cannot receive an API key until approved.",
              { code: "board_approval_required" },
            );
          }
          const configureDecision = await authz.decide({
            actor: authActor,
            action: "agent_config:update",
            resource: { type: "agent", companyId: targetCompanyId, agentId: agent.id },
          });
          if (!configureDecision.allowed) {
            throw forbidden(
              configureDecision.explanation ??
                "Missing permission to manage the target agent",
              { code: "forbidden", reason: configureDecision.reason },
            );
          }
        } else {
          if (targetCompany.requireBoardApprovalForNewAgents) {
            throw conflict(
              "Direct agent creation requires approval. Use POST /api/companies/:companyId/agent-hires to create a pending hire approval.",
              { code: "board_approval_required" },
            );
          }
          agent = await createHeadlessAgentInTransaction(tx as unknown as Db, {
            companyId: targetCompanyId,
            name: requestedName,
            role: normalizeAgentRole(challenge.requestedAgentRole),
            createdByUserId: userId,
          });
        }

        const [createdAgentKey] = await tx
          .insert(agentApiKeys)
          .values({
            agentId: agent.id,
            companyId: targetCompanyId,
            name: challenge.pendingKeyName,
            keyHash: challenge.pendingKeyHash,
            responsibleUserId: userId,
          })
          .returning();

        const approvedAt = challenge.approvedAt ?? new Date();
        const updated = await tx
          .update(cliAuthChallenges)
          .set({
            approvedByUserId: userId,
            approvedAgentId: agent.id,
            requestedCompanyId: targetCompanyId,
            approvedAt,
            updatedAt: new Date(),
          })
          .where(eq(cliAuthChallenges.id, challenge.id))
          .returning()
          .then((rows) => rows[0] ?? challenge);

        await logActivity(tx as unknown as Db, {
          companyId: targetCompanyId,
          actorType: "user",
          actorId: userId,
          action: "agent_api_key.created",
          entityType: "agent",
          entityId: agent.id,
          details: {
            agentId: agent.id,
            agentName: agent.name,
            agentApiKeyId: createdAgentKey.id,
            name: createdAgentKey.name,
            challengeId: updated.id,
          },
        }, publications);

        return { status: "approved" as const, challenge: updated, created: true };
      }

      let boardKeyId = challenge.boardApiKeyId;
      if (!boardKeyId) {
        const createdKey = await tx
          .insert(boardApiKeys)
          .values({
            userId,
            name: challenge.pendingKeyName,
            keyHash: challenge.pendingKeyHash,
            expiresAt: boardApiKeyExpiresAt(),
          })
          .returning()
          .then((rows) => rows[0]);
        boardKeyId = createdKey.id;
      }

      const approvedAt = challenge.approvedAt ?? new Date();
      const updated = await tx
        .update(cliAuthChallenges)
        .set({
          approvedByUserId: userId,
          boardApiKeyId: boardKeyId,
          approvedAt,
          updatedAt: new Date(),
        })
        .where(eq(cliAuthChallenges.id, challenge.id))
        .returning()
        .then((rows) => rows[0] ?? challenge);

      const companyIds = await activityCompanyIdsForAccess(access, challenge.requestedCompanyId, tx);
      for (const companyId of companyIds) {
        await logActivity(tx as unknown as Db, {
          companyId, actorType: "user", actorId: userId,
          action: "board_api_key.created", entityType: "user", entityId: userId,
          details: {
            boardApiKeyId: updated.boardApiKeyId,
            requestedAccess: updated.requestedAccess,
            requestedCompanyId: updated.requestedCompanyId,
            challengeId: updated.id,
          },
        }, publications);
      }
      return { status: "approved" as const, challenge: updated, created: true };
    });
    for (const publication of publications) {
      try { publishActivity(publication); }
      catch (err) { logger.warn({ err }, "Failed to publish committed CLI approval activity"); }
    }
    return result;
  }

  async function cancelCliAuthChallenge(id: string, token: string) {
    return db.transaction(async tx => {
      await tx.execute(sql`select ${cliAuthChallenges.id} from ${cliAuthChallenges} where ${cliAuthChallenges.id} = ${id} for update`);
      const challenge = await tx.select().from(cliAuthChallenges)
        .where(eq(cliAuthChallenges.id, id)).then(rows => rows[0] ?? null);
      if (!challenge || !tokenHashesMatch(challenge.secretHash, hashBearerToken(token))) {
        throw notFound("CLI auth challenge not found");
      }
      const status = challengeStatusForRow(challenge);
      if (status !== "pending") return { status, challenge };
      const updated = await tx.update(cliAuthChallenges)
        .set({ cancelledAt: new Date(), updatedAt: new Date() })
        .where(eq(cliAuthChallenges.id, challenge.id)).returning()
        .then(rows => rows[0] ?? challenge);
      return { status: "cancelled" as const, challenge: updated };
    });
  }

  async function assertCurrentBoardKey(keyId: string | undefined, userId: string | undefined) {
    if (!keyId || !userId) throw conflict("User API key context is required");
    const key = await db
      .select()
      .from(boardApiKeys)
      .where(and(eq(boardApiKeys.id, keyId), eq(boardApiKeys.userId, userId)))
      .then((rows) => rows[0] ?? null);
    if (!key || key.revokedAt) throw notFound("User API key not found");
    return key;
  }

  return {
    resolveBoardAccess,
    findBoardApiKeyByToken,
    authenticateBoardApiKey,
    touchBoardApiKey,
    revokeBoardApiKey,
    createNamedBoardApiKey,
    listBoardApiKeys,
    getBoardApiKeyForUser,
    createCliAuthChallenge,
    getCliAuthChallengeBySecret,
    describeCliAuthChallenge,
    approveCliAuthChallenge,
    cancelCliAuthChallenge,
    assertCurrentBoardKey,
    resolveBoardActivityCompanyIds,
  };
}
