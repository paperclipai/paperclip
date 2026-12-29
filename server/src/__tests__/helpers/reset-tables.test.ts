import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "@paperclipai/db";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./embedded-postgres.js";
import { resetTables } from "./reset-tables.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("resetTables", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-reset-tables-");
    db = createDb(database.connectionString);
    await db.execute(sql.raw(`
      create table reset_root (id serial primary key);
      create table reset_child (id bigint generated always as identity primary key, root_id int not null references reset_root, parent_id bigint references reset_child);
      create table reset_grandchild (child_id bigint not null references reset_child);
      create table reset_other (id serial primary key);
      create function reset_refuse() returns trigger language plpgsql as $$ begin raise exception 'append only'; end $$;
      create trigger reset_append_only before delete on reset_grandchild for each row execute function reset_refuse();
    `));
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  const seed = () => db.execute(sql.raw(`
    insert into reset_root default values;
    insert into reset_child (root_id) select max(id) from reset_root;
    insert into reset_child (root_id, parent_id) select root_id, id from reset_child;
    insert into reset_grandchild select max(id) from reset_child;
    insert into reset_other default values;
  `));
  const state = async () => (await db.execute(sql.raw(`
    select (select count(*)::int from reset_root) as roots, (select count(*)::int from reset_child) as children,
      (select count(*)::int from reset_grandchild) as grandchildren, (select count(*)::int from reset_other) as others
  `)))[0];

  beforeEach(async () => {
    await db.execute(sql.raw("truncate reset_root, reset_other restart identity cascade"));
    await seed();
  });

  it("leaves the same rows and identities as a cascading truncate", async () => {
    expect(await state()).toEqual({ roots: 1, children: 2, grandchildren: 1, others: 1 });
    await resetTables(db, "reset_root");
    expect(await state()).toEqual({ roots: 0, children: 0, grandchildren: 0, others: 1 });
    await seed();
    expect((await db.execute(sql`select max(id)::int as id from reset_root`))[0]).toEqual({ id: 1 });
    expect((await db.execute(sql`select max(id)::int as id from reset_child`))[0]).toEqual({ id: 2 });
    expect((await db.execute(sql`select max(id)::int as id from reset_other`))[0]).toEqual({ id: 2 });
  });

  it("restores foreign keys and triggers for the statements that follow", async () => {
    await resetTables(db, "reset_root");
    await expect(db.execute(sql`insert into reset_child (root_id) values (99)`)).rejects.toMatchObject({
      cause: expect.objectContaining({ code: "23503" }),
    });
    await seed();
    await expect(db.execute(sql`delete from reset_grandchild`)).rejects.toMatchObject({
      cause: expect.objectContaining({ message: "append only" }),
    });
  });

  it("waits for a write that is still in progress and removes its rows", async () => {
    let finishWrite!: () => void;
    let wrote!: () => void;
    const written = new Promise<void>((resolve) => { wrote = resolve; });
    const held = new Promise<void>((resolve) => { finishWrite = resolve; });
    const write = db.transaction(async (tx) => {
      await tx.execute(sql`insert into reset_child (root_id) select max(id) from reset_root`);
      wrote();
      await held;
    });
    await written;
    const reset = resetTables(db, "reset_root");
    try {
      await expect.poll(async () => (await db.execute(sql`select count(*)::int as waiting from pg_locks where not granted`))[0])
        .toEqual({ waiting: 1 });
    } finally {
      finishWrite();
      await Promise.allSettled([write, reset]);
    }
    await Promise.all([write, reset]);
    expect(await state()).toMatchObject({ roots: 0, children: 0, grandchildren: 0 });
  });
});
