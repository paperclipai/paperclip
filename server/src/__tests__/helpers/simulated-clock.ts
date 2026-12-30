import { sql } from "drizzle-orm";
import type { createDb } from "@paperclipai/db";

type Database = ReturnType<typeof createDb>;

/**
 * Moves the whole process and its test database through time together, so a
 * test can watch hours of background recovery in seconds. JavaScript's `Date`
 * and SQL's `now()` (including column defaults) read the same offset. Timers
 * keep real time, so real I/O and real waits still work.
 *
 * Use only with a disposable database: it shadows `now()` for that database,
 * on connections opened after this call.
 */
export async function installSimulatedClock(db: Database) {
  const RealDate = globalThis.Date;
  let offsetMs = 0;
  await db.execute(sql.raw(`create schema if not exists test_clock`));
  await db.execute(sql.raw(`create table test_clock.clock (offset_ms bigint not null)`));
  await db.execute(sql.raw(`insert into test_clock.clock values (0)`));
  for (const name of ["now", "clock_timestamp"]) {
    await db.execute(sql.raw(`create function test_clock.${name}() returns timestamptz language sql stable as
      $$ select pg_catalog.${name}() + (select offset_ms from test_clock.clock) * interval '1 millisecond' $$`));
  }
  await db.execute(sql.raw(`do $$ declare c record; begin
    for c in select table_schema, table_name, column_name from information_schema.columns
      where table_schema = 'public' and column_default = 'now()' and data_type = 'timestamp with time zone' loop
      execute format('alter table %I.%I alter column %I set default test_clock.now()', c.table_schema, c.table_name, c.column_name);
    end loop;
    execute format('alter database %I set search_path = test_clock, pg_catalog, public', current_database());
  end $$`));

  class SimulatedDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(RealDate.now() + offsetMs);
      else super(...(args as [number]));
    }
    static now() { return RealDate.now() + offsetMs; }
  }
  globalThis.Date = SimulatedDate as DateConstructor;

  return {
    async advance(connected: Database, ms: number) {
      offsetMs += ms;
      await connected.execute(sql`update test_clock.clock set offset_ms = ${offsetMs}`);
    },
    restore() { globalThis.Date = RealDate; },
  };
}
