import { eq, sql } from "drizzle-orm";
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import type postgres from "postgres";
import { describe, expect, it } from "vitest";
import { drizzleWithLazyTransactionQueries } from "./lazy-transaction-queries.js";

const fixture = pgTable("drizzle_driver_prepare_fixture", { id: text("id").primaryKey(), value: integer("value").notNull() });

function fakeClient() {
  const calls: unknown[][] = [];
  const result = Object.assign(Promise.resolve([]), { values: () => Promise.resolve([]) });
  const client = { options: { parsers: {}, serializers: {} }, unsafe: (...args: unknown[]) => { calls.push(args); return result; } };
  return { calls, client: client as unknown as postgres.Sql };
}

describe("Drizzle postgres.js queries", () => {
  it("leave preparation to the client for unnamed and named queries", async () => {
    const { calls, client } = fakeClient();
    const db = drizzleWithLazyTransactionQueries(client, { fixture });
    await db.select().from(fixture).where(eq(fixture.id, "a"));
    await db.select().from(fixture).where(eq(fixture.id, sql.placeholder("id"))).prepare("named_fixture_read").execute({ id: "b" });
    await db.execute(sql`select ${1}::integer`);
    expect(calls).toHaveLength(3);
    for (const call of calls) expect(call).toHaveLength(2);
    expect(calls.map(call => call[1])).toEqual([["a"], ["b"], [1]]);
  });
});
