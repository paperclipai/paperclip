import { Param, sql, type DriverValueEncoder } from "drizzle-orm";
import type { Db } from "@paperclipai/db";

export function preparedStatements<Shape extends string, Statement, Client extends object = Db>(
  prepare: (db: Client, shape: Shape) => Statement,
) {
  const statements = new WeakMap<Client, Map<Shape, Statement>>();
  return (db: Client, shape: Shape): Statement => {
    let shapes = statements.get(db);
    if (!shapes) statements.set(db, shapes = new Map());
    let statement = shapes.get(shape);
    if (!statement) shapes.set(shape, statement = prepare(db, shape));
    return statement;
  };
}

export function preparedStatement<Statement, Client extends object = Db>(prepare: (db: Client) => Statement) {
  const statements = new WeakMap<Client, Statement>();
  return (db: Client): Statement => {
    let statement = statements.get(db);
    if (!statement) statements.set(db, statement = prepare(db));
    return statement;
  };
}

export function columnPlaceholder(name: string, column: DriverValueEncoder<unknown, unknown>): Param {
  return new Param(sql.placeholder(name), column);
}
