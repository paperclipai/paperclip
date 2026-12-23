import { types as utilTypes } from "node:util";
import { is, Param, sql, type DriverValueEncoder, type SQL } from "drizzle-orm";
import { PgDialect, PgTransaction } from "drizzle-orm/pg-core";
import { databaseStatementCount, recordDatabaseStatement, type Db } from "@paperclipai/db";

interface RebindablePreparedQuery {
  query?: { sql: string; params: unknown[] };
  fields?: unknown;
  queryMetadata?: unknown;
  cacheConfig?: unknown;
  customResultMapper?: unknown;
  joinsNotNullableMap?: unknown;
  authToken?: unknown;
  isResponseInArrayMode?: () => boolean;
  setToken?: (token: unknown) => unknown;
}

interface DrizzleClientLike {
  dialect?: object;
  session?: {
    prepareQuery?: (
      query: { sql: string; params: unknown[] },
      fields: unknown,
      name: string | undefined,
      isResponseInArrayMode: boolean,
      customResultMapper?: unknown,
      queryMetadata?: unknown,
      cacheConfig?: unknown,
    ) => unknown;
  };
}

export function supportsPreparedStatements(db: unknown): boolean {
  return (
    typeof db === "object" &&
    db !== null &&
    typeof (db as { transaction?: unknown }).transaction === "function" &&
    "_" in db
  );
}

function isRebindableTransaction(db: unknown): db is DrizzleClientLike {
  return is(db, PgTransaction);
}

function rebindPreparedStatement<Statement>(template: Statement, db: object): Statement | null {
  if (!template || typeof template !== "object") return null;
  const session = (db as DrizzleClientLike).session;
  if (!session || typeof session.prepareQuery !== "function") return null;
  const tpl = template as RebindablePreparedQuery;
  if (!tpl.query || typeof tpl.isResponseInArrayMode !== "function") return null;
  const rebound = session.prepareQuery(
    tpl.query,
    tpl.fields,
    "",
    tpl.isResponseInArrayMode(),
    tpl.customResultMapper,
    tpl.queryMetadata,
    tpl.cacheConfig,
  ) as RebindablePreparedQuery;
  rebound.joinsNotNullableMap = tpl.joinsNotNullableMap;
  if (typeof rebound.setToken === "function" && tpl.authToken !== undefined) {
    rebound.setToken(tpl.authToken);
  }
  return rebound as unknown as Statement;
}

export function preparedStatements<Shape extends string, Statement, Client extends object = Db>(
  prepare: (db: Client, shape: Shape) => Statement,
) {
  const statements = new WeakMap<Client, Map<Shape, Statement>>();
  const templatesByDialect = new WeakMap<object, Map<Shape, Statement>>();
  return (db: Client, shape: Shape): Statement => {
    let shapes = statements.get(db);
    if (!shapes) statements.set(db, shapes = new Map());
    let statement = shapes.get(shape);
    if (statement) return statement;
    if (isRebindableTransaction(db) && db.dialect) {
      let dialectShapes = templatesByDialect.get(db.dialect);
      const template = dialectShapes?.get(shape);
      if (template) {
        const rebound = rebindPreparedStatement(template, db);
        if (rebound) {
          shapes.set(shape, rebound);
          return rebound;
        }
      }
      statement = prepare(db, shape);
      shapes.set(shape, statement);
      if (!dialectShapes) templatesByDialect.set(db.dialect, dialectShapes = new Map());
      dialectShapes.set(shape, statement);
      return statement;
    }
    statement = prepare(db, shape);
    shapes.set(shape, statement);
    return statement;
  };
}

export function preparedStatement<Statement, Client extends object = Db>(prepare: (db: Client) => Statement) {
  const statements = new WeakMap<Client, Statement>();
  const templatesByDialect = new WeakMap<object, Statement>();
  return (db: Client): Statement => {
    let statement = statements.get(db);
    if (statement) return statement;
    if (isRebindableTransaction(db) && db.dialect) {
      const template = templatesByDialect.get(db.dialect);
      if (template) {
        const rebound = rebindPreparedStatement(template, db);
        if (rebound) {
          statements.set(db, rebound);
          return rebound;
        }
      }
      statement = prepare(db);
      statements.set(db, statement);
      templatesByDialect.set(db.dialect, statement);
      return statement;
    }
    statement = prepare(db);
    statements.set(db, statement);
    return statement;
  };
}

export function columnPlaceholder(name: string, column: DriverValueEncoder<unknown, unknown>): Param {
  return new Param(sql.placeholder(name), column);
}

export type UnsafeSqlClient = {
  unsafe: <T extends unknown[]>(query: string, params?: unknown[]) => Promise<T>;
  logQuery?: (query: string, params: unknown[]) => void;
};

export function getUnsafeSqlClient(db: unknown): UnsafeSqlClient | null {
  if (!db || typeof db !== "object" || utilTypes.isProxy(db)) return null;
  const candidate = db as {
    $client?: { unsafe?: UnsafeSqlClient["unsafe"] };
    session?: {
      client?: { unsafe?: UnsafeSqlClient["unsafe"] };
      logger?: { logQuery?: (query: string, params: unknown[]) => void };
      prepareQuery?: unknown;
    };
  };
  // Respect statement-limited or instrumented sessions (e.g. createStatementLimitedDb)
  // that override `prepareQuery` on the session instance.
  if (candidate.session && Object.prototype.hasOwnProperty.call(candidate.session, "prepareQuery")) {
    return null;
  }
  const logger = candidate.session?.logger;
  const logQuery = typeof logger?.logQuery === "function" ? (q: string, p: unknown[]) => logger.logQuery!(q, p) : undefined;
  const sessionClient = candidate.session?.client;
  if (sessionClient && typeof sessionClient.unsafe === "function") {
    return { unsafe: sessionClient.unsafe.bind(sessionClient), logQuery };
  }
  const rootClient = candidate.$client;
  if (rootClient && typeof rootClient.unsafe === "function") {
    return { unsafe: rootClient.unsafe.bind(rootClient), logQuery };
  }
  return null;
}

const sharedPgDialect = new PgDialect();

export type CompiledSqlTemplate<Ctx> = {
  sql: string;
  bind: (ctx: Ctx) => unknown[];
};

/**
 * Compiles a Drizzle `SQL` AST once using sentinel values and produces a
 * reusable `{ sql, bind }` template that executes directly via `client.unsafe`
 * without re-running `buildQueryFromSourceParams` on every call.
 */
export function compileSqlTemplate<Ctx>(
  query: SQL,
  resolveSentinel: (param: unknown) => ((ctx: Ctx) => unknown) | null,
): CompiledSqlTemplate<Ctx> {
  const compiled = sharedPgDialect.sqlToQuery(query);
  const getters = compiled.params.map((param) => {
    const resolver = resolveSentinel(param);
    return resolver ?? (() => param);
  });
  return {
    sql: compiled.sql,
    bind: (ctx: Ctx) => {
      const bound = new Array<unknown>(getters.length);
      for (let i = 0; i < getters.length; i += 1) {
        bound[i] = getters[i]!(ctx);
      }
      return bound;
    },
  };
}

export async function executeUnsafeSql<T extends Record<string, unknown>>(
  client: UnsafeSqlClient,
  queryText: string,
  params: unknown[],
): Promise<T[]> {
  const beforeCount = databaseStatementCount();
  client.logQuery?.(queryText, params);
  if (databaseStatementCount() === beforeCount) {
    recordDatabaseStatement();
  }
  return client.unsafe<T[]>(queryText, params);
}
