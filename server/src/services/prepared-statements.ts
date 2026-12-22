import { is, Param, sql, type DriverValueEncoder } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";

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
