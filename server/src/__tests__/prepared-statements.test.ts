import { eq, fillPlaceholders, sql } from "drizzle-orm";
import { PgDialect, PgTransaction, pgTable, timestamp, uuid } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import {
  columnPlaceholder,
  preparedStatement,
  preparedStatements,
  supportsPreparedStatements,
} from "../services/prepared-statements.js";

describe("prepared statements", () => {
  it("prepares a shape one time for a client, and again for another client or shape", () => {
    const prepare = vi.fn((db: Db, shape: "first" | "after") => ({ db, shape }));
    const statements = preparedStatements(prepare);
    const root = {} as Db, transaction = {} as Db;
    const first = statements(root, "first");
    expect(statements(root, "first")).toBe(first);
    expect(statements(root, "after")).not.toBe(first);
    expect(statements(root, "after")).toBe(statements(root, "after"));
    expect(statements(transaction, "first")).toEqual({ db: transaction, shape: "first" });
    expect(statements(transaction, "first")).not.toBe(first);
    expect(prepare.mock.calls).toEqual([[root, "first"], [root, "after"], [transaction, "first"]]);
  });

  it("prepares a single statement one time for each client", () => {
    const prepare = vi.fn((db: Db) => ({ db }));
    const statement = preparedStatement(prepare);
    const root = {} as Db, other = {} as Db;
    const first = statement(root);
    expect(statement(root)).toBe(first);
    expect(statement(other)).toEqual({ db: other });
    expect(statement(other)).not.toBe(first);
    expect(prepare.mock.calls).toEqual([[root], [other]]);
  });

  it("rebinds a compiled prepared query across PgTransaction instances sharing the same dialect without rebuilding AST", () => {
    const sharedDialect = new PgDialect();
    const makeSession = (tag: string) => ({
      tag,
      prepareQuery: vi.fn((query, fields, _name, isResponseInArrayMode, customResultMapper, queryMetadata, cacheConfig) => ({
        tag,
        query,
        fields,
        customResultMapper,
        queryMetadata,
        cacheConfig,
        joinsNotNullableMap: undefined as unknown,
        authToken: undefined as unknown,
        isResponseInArrayMode: () => isResponseInArrayMode,
        setToken(token: unknown) {
          this.authToken = token;
          return this;
        },
      })),
    });
    const makeTx = (tag: string) =>
      Object.assign(Object.create(PgTransaction.prototype), {
        dialect: sharedDialect,
        session: makeSession(tag),
      }) as { dialect: PgDialect; session: ReturnType<typeof makeSession> };
    const tx1 = makeTx("tx1");
    const tx2 = makeTx("tx2");
    const prepare = vi.fn((client: typeof tx1) => {
      const prepared = client.session.prepareQuery(
        { sql: "select $1", params: [sql.placeholder("id")] },
        [{ path: ["id"] }],
        "stmt_test",
        true,
        undefined,
        { type: "select", tables: ["t"] },
        undefined,
      );
      prepared.joinsNotNullableMap = { t: true };
      return prepared;
    });
    const statement = preparedStatement(prepare);
    const first = statement(tx1);
    const second = statement(tx2);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(tx2.session.prepareQuery).toHaveBeenCalledTimes(1);
    expect(second.tag).toBe("tx2");
    expect(second.query).toBe(first.query);
    expect(second.joinsNotNullableMap).toEqual({ t: true });
    expect(statement(tx2)).toBe(second);
    expect(tx2.session.prepareQuery).toHaveBeenCalledTimes(1);

    // Non-transaction clients (e.g. root Db or Proxy(db)) never bypass prepare() via dialect rebinding.
    const rootClient = { dialect: sharedDialect, session: makeSession("root") };
    const proxiedRoot = new Proxy(rootClient, {});
    const rootStmt = statement(rootClient);
    const proxyStmt = statement(proxiedRoot);
    expect(prepare).toHaveBeenCalledTimes(3);
    expect(rootStmt.tag).toBe("root");
    expect(proxyStmt).not.toBe(rootStmt);
  });

  it("detects real Drizzle clients with supportsPreparedStatements", () => {
    expect(supportsPreparedStatements(null)).toBe(false);
    expect(supportsPreparedStatements({})).toBe(false);
    expect(supportsPreparedStatements({ transaction: () => {} })).toBe(false);
    expect(supportsPreparedStatements({ transaction: () => {}, _: {} })).toBe(true);
  });

  it("encodes a placeholder value with the column, as the query builder encodes a bound value", () => {
    const table = pgTable("prepared_statement_fixture", { id: uuid("id"), at: timestamp("at", { withTimezone: true }) });
    const at = new Date("2026-11-12T10:00:00.123Z");
    const dialect = new PgDialect();
    const bound = dialect.sqlToQuery(sql`select 1 from ${table} where ${eq(table.at, at)} and ${eq(table.id, "a")}`);
    const prepared = dialect.sqlToQuery(sql`select 1 from ${table} where ${eq(table.at, columnPlaceholder("at", table.at))} and ${
      eq(table.id, sql.placeholder("id"))}`);
    expect(prepared.sql).toBe(bound.sql);
    expect(fillPlaceholders(prepared.params, { at, id: "a" })).toEqual(bound.params);
    expect(bound.params).toEqual(["2026-11-12T10:00:00.123Z", "a"]);
  });
});
