import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { companies, createDb, goals } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { HttpError } from "../errors.js";
import { isUuidText } from "../database-id-filter.js";
import { getDefaultCompanyGoal, goalService } from "../services/goals.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import { createPluginEventBus } from "../services/plugin-event-bus.js";
import { createHostClientHandlers } from "../../../packages/plugins/sdk/src/host-client-factory.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Goal parent company tests unsupported: ${support.reason}`);

describeDatabase("goal parent company validation", () => {
  let db!: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let sequence = 0;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-goal-parent-company-");
    db = createDb(database.connectionString, { maxConnections: 6 });
  }, 20_000);
  afterEach(async () => {
    await db.delete(goals);
    await db.delete(companies);
  });
  afterAll(async () => { await database?.cleanup(); });

  async function company() {
    const [row] = await db.insert(companies).values({
      name: "Synthetic goal boundary fixture", issuePrefix: `GP${++sequence}`,
    }).returning();
    return row.id;
  }

  it("keeps same-company team/task hierarchy and achieved updates usable", async () => {
    const companyId = await company();
    const service = goalService(db);
    const parent = await service.create(companyId, { title: "Team", level: "team" });
    const child = await service.create(companyId, { title: "Task", level: "task", parentId: parent.id });
    const updated = await service.update(child.id, { title: "Checked", description: "Synthetic", status: "achieved" });
    expect(updated).toMatchObject({ companyId, parentId: parent.id, status: "achieved", title: "Checked" });
    const replacement = await service.create(companyId, { title: "Replacement", level: "team", status: "achieved" });
    expect(await service.update(child.id, { parentId: replacement.id })).toMatchObject({ parentId: replacement.id });
    expect(await service.update(child.id, { title: "Title only" })).toMatchObject({ parentId: replacement.id, title: "Title only" });
    expect(await service.update(child.id, { parentId: null })).toMatchObject({ parentId: null });
  });

  it("rejects a foreign parent before inserting a child", async () => {
    const home = await company();
    const foreign = await company();
    const service = goalService(db);
    const parent = await service.create(foreign, { title: "Foreign parent" });
    const failure = await service.create(home, { title: "Must not exist", parentId: parent.id })
      .then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(HttpError);
    expect((failure as HttpError).status).toBe(422);
    expect((failure as Error).message).toBe("Parent goal not found in this company");
    expect(await service.list(home)).toEqual([]);
    expect(await service.getById(parent.id)).toMatchObject({ companyId: foreign });
  });

  it("rejects a foreign parent update atomically and preserves the existing hierarchy", async () => {
    const home = await company();
    const foreign = await company();
    const service = goalService(db);
    const parent = await service.create(home, { title: "Home parent" });
    const child = await service.create(home, { title: "Original", parentId: parent.id });
    const other = await service.create(foreign, { title: "Foreign parent" });
    const failure = await service.update(child.id, { title: "Must not change", parentId: other.id })
      .then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(HttpError);
    expect((failure as HttpError).status).toBe(422);
    expect((failure as Error).message).toBe("Parent goal not found in this company");
    const [stored] = await db.select().from(goals).where(eq(goals.id, child.id));
    expect(stored).toMatchObject({ companyId: home, title: "Original", parentId: parent.id });
  });

  it("uses the same denial for missing parents on create and update without changing rows", async () => {
    const companyId = await company();
    const service = goalService(db);
    const child = await service.create(companyId, { title: "Original" });
    const parentId = "db7da378-99a6-43ea-964f-000000000000";
    for (const write of [
      () => service.create(companyId, { title: "Must not exist", parentId }),
      () => service.update(child.id, { title: "Must not change", parentId }),
    ]) {
      const failure = await write().then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(HttpError);
      expect((failure as HttpError).status).toBe(422);
      expect((failure as Error).message).toBe("Parent goal not found in this company");
    }
    expect(await service.list(companyId)).toMatchObject([{ id: child.id, title: "Original", parentId: null }]);
  });

  it("treats a malformed goal id as missing without querying Postgres with it", async () => {
    const companyId = await company();
    const service = goalService(db);
    const goal = await service.create(companyId, { title: "Kept" });
    for (const id of ["probe-not-a-uuid", "", `${goal.id}x`]) {
      expect(await service.getById(id)).toBeNull();
      expect(await service.update(id, { title: "Must not change" })).toBeNull();
      expect(await service.remove(id)).toBeNull();
    }
    expect(await service.getById(goal.id.toUpperCase())).toMatchObject({ id: goal.id, title: "Kept" });
    const compact = goal.id.replaceAll("-", "");
    expect(await service.getById(compact)).toMatchObject({ id: goal.id });
    expect(await service.getById(`{${goal.id}}`)).toMatchObject({ id: goal.id });
    expect(await service.getById(compact.replace(/(.{4})(?!$)/g, "$1-"))).toMatchObject({ id: goal.id });
  });

  it("accepts exactly the uuid spellings Postgres accepts", async () => {
    const base = "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11";
    const compact = base.replaceAll("-", "");
    const spellings = [
      base, base.toUpperCase(), compact, `{${base}}`, `{${compact}}`,
      "a0ee-bc99-9c0b-4ef8-bb6d-6bb9-bd38-0a11", "{a0eebc99-9c0b4ef8-bb6d6bb9-bd380a11}",
      "", "probe-not-a-uuid", `${base}x`, `{${base}`, `${base}}`, `-${base}`, `${base}-`,
      "a0eebc99--9c0b-4ef8-bb6d-6bb9bd380a11", "a0eeb-c999c0b4ef8bb6d6bb9bd380a11", `${compact}0`,
      compact.slice(1), ` ${base}`, `${base} `, "00000000-0000-0000-0000-00000000000g",
    ];
    for (const value of spellings) {
      const postgresAccepts = await db.execute(sql`select ${value}::uuid`).then(() => true, () => false);
      expect({ value, accepted: isUuidText(value) }).toEqual({ value, accepted: postgresAccepts });
    }
  });

  it("keeps a missing update target as null", async () => {
    expect(await goalService(db).update("db7da378-99a6-43ea-964f-000000000000", { title: "Missing" })).toBeNull();
  });

  it("rejects raw plugin patches that move the goal to another company", async () => {
    const home = await company();
    const foreign = await company();
    const service = goalService(db);
    const parent = await service.create(home, { title: "Home parent" });
    const child = await service.create(home, { title: "Original", parentId: parent.id });
    const patch = { companyId: foreign, parentId: parent.id, title: "Must not change" };
    const failure = await service.update(child.id, patch as any)
      .then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(HttpError);
    expect((failure as HttpError).status).toBe(422);
    expect(await service.getById(child.id)).toMatchObject({ companyId: home, title: "Original", parentId: parent.id });
  });

  it("keeps runtime identity fields out of allowed same-company updates", async () => {
    const companyId = await company();
    const service = goalService(db);
    const goal = await service.create(companyId, { title: "Original" });
    const unwantedId = "db7da378-99a6-43ea-964f-000000000000";
    const patch = { id: unwantedId, companyId, title: "Allowed" };
    expect(await service.update(goal.id, patch as any)).toMatchObject({ id: goal.id, companyId, title: "Allowed" });
    expect(await service.getById(unwantedId)).toBeNull();
  });

  it("enforces the company boundary through the actual plugin host raw-patch producer", async () => {
    const home = await company();
    const foreign = await company();
    const service = goalService(db);
    const parent = await service.create(home, { title: "Home parent" });
    const child = await service.create(home, { title: "Original", parentId: parent.id });
    const host = buildHostServices(db, "goal-test-plugin", "goal-test", createPluginEventBus());
    try {
      const failure = await host.goals.update({ companyId: home, goalId: child.id,
        patch: { companyId: foreign, parentId: parent.id, title: "Must not change" },
      }).then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(HttpError);
      expect((failure as HttpError).status).toBe(422);
      expect(await service.getById(child.id)).toMatchObject({ companyId: home, title: "Original", parentId: parent.id });
      expect(await host.goals.update({ companyId: home, goalId: child.id, patch: { title: "Allowed" } }))
        .toMatchObject({ companyId: home, title: "Allowed", parentId: parent.id });
    } finally {
      host.dispose();
    }
  });

  it.each([
    { name: "null", patch: null },
    { name: "missing", patch: undefined },
    { name: "array", patch: [] },
    { name: "string", patch: "invalid" },
    { name: "null-title", patch: { title: null } },
    { name: "non-GUID-parent", patch: { parentId: 17 } },
  ])("rejects a malformed plugin patch $name without writing", async ({ patch }) => {
    const companyId = await company();
    const service = goalService(db);
    const goal = await service.create(companyId, { title: "Original" });
    const host = buildHostServices(db, "goal-test-plugin", "goal-test", createPluginEventBus());
    const handlers = createHostClientHandlers({ pluginId: "goal-test", capabilities: ["goals.update"], services: host });
    try {
      const failure = await handlers["goals.update"]({ companyId, goalId: goal.id, patch: patch as any },
        { invocationScope: { companyId } }).then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(HttpError);
      expect((failure as HttpError).status).toBe(422);
      expect(await service.getById(goal.id)).toMatchObject({ title: "Original", updatedAt: goal.updatedAt });
    } finally {
      host.dispose();
    }
  });

  it("keeps the checked parent alive through a concurrent child creation", async () => {
    const companyId = await company();
    const service = goalService(db);
    const parent = await service.create(companyId, { title: "Parent" });
    await db.execute(sql`create function goal_parent_insert_gate() returns trigger language plpgsql as $$
      begin
        perform pg_advisory_xact_lock_shared(hashtextextended(current_database() || 'goal-parent-insert', 0));
        return new;
      end $$`);
    await db.execute(sql`create trigger goal_parent_insert_gate before insert on goals
      for each row execute function goal_parent_insert_gate()`);
    let release!: () => void;
    let ready!: (pid: number) => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const gateReady = new Promise<number>((resolve) => { ready = resolve; });
    const gate = db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(current_database() || 'goal-parent-insert', 0))`);
      const [owner] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      ready(owner.pid);
      await released;
    });
    let creation: Promise<unknown> | undefined;
    let deletion: Promise<unknown> | undefined;
    try {
      const gatePid = await Promise.race([gateReady, gate]);
      if (gatePid === undefined) throw new Error("Insert gate ended before it was ready");
      creation = service.create(companyId, { title: "Child", parentId: parent.id });
      void creation.catch(() => {});
      await expect.poll(async () => {
        const [waiting] = await db.execute<{ count: number }>(sql`select count(*)::int as count from pg_locks
          where locktype = 'advisory' and not granted and ${gatePid} = any(pg_blocking_pids(pid))`);
        return waiting.count;
      }, { timeout: 5_000 }).toBe(1);
      let deletionPid!: number;
      let deletionReady!: () => void;
      let deletionSettled = false;
      const deletionStarted = new Promise<void>((resolve) => { deletionReady = resolve; });
      deletion = db.transaction(async (tx) => {
        const [owner] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        deletionPid = owner.pid;
        deletionReady();
        await tx.delete(goals).where(eq(goals.id, parent.id));
      }).finally(() => { deletionSettled = true; });
      void deletion.catch(() => {});
      const results = Promise.allSettled([creation, deletion]);
      await Promise.race([deletionStarted, deletion]);
      await expect.poll(async () => {
        const [state] = await db.execute<{ blocked: boolean }>(sql`select cardinality(pg_blocking_pids(${deletionPid})) > 0 as blocked`);
        return deletionSettled || state.blocked;
      }, { timeout: 5_000 }).toBe(true);
      const deleteWasBlocked = !deletionSettled;
      release();
      await gate;
      const [created, deleted] = await results;
      const code = (result: PromiseSettledResult<unknown>) => result.status === "rejected"
        ? result.reason?.cause?.code ?? result.reason?.code ?? String(result.reason) : null;
      expect({ deleteWasBlocked, createError: code(created), deleteError: code(deleted) })
        .toEqual({ deleteWasBlocked: true, createError: null, deleteError: "23503" });
    } finally {
      release();
      await Promise.allSettled([gate, ...(creation ? [creation] : []), ...(deletion ? [deletion] : [])]);
      await db.execute(sql`drop trigger goal_parent_insert_gate on goals`);
      await db.execute(sql`drop function goal_parent_insert_gate()`);
    }
  });

  it("allows concurrent parent edits without conflicting with foreign-key checks", async () => {
    const companyId = await company();
    const service = goalService(db);
    const first = await service.create(companyId, { title: "First" });
    const second = await service.create(companyId, { title: "Second" });
    await db.execute(sql`create function goal_parent_test_gate() returns trigger language plpgsql as $$
      begin
        perform pg_advisory_xact_lock_shared(hashtextextended(current_database() || 'goal-parent-test', 0));
        return new;
      end $$`);
    await db.execute(sql`create trigger goal_parent_test_gate before update on goals
      for each row execute function goal_parent_test_gate()`);
    let release!: () => void;
    let ready!: (pid: number) => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const gateReady = new Promise<number>((resolve) => { ready = resolve; });
    const gate = db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(current_database() || 'goal-parent-test', 0))`);
      const [owner] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      ready(owner.pid);
      await released;
    });
    let edits: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      const ownerPid = await Promise.race([gateReady, gate]);
      if (ownerPid === undefined) throw new Error("Update gate ended before it was ready");
      edits = Promise.allSettled([
        service.update(first.id, { parentId: second.id }),
        service.update(second.id, { parentId: first.id }),
      ]);
      await expect.poll(async () => {
        const [waiting] = await db.execute<{ count: number }>(sql`select count(*)::int as count
          from pg_locks where locktype = 'advisory' and not granted
          and ${ownerPid} = any(pg_blocking_pids(pid))`);
        return waiting.count;
      }, { timeout: 5_000 }).toBe(2);
      release();
      await gate;
      const failures = (await edits).flatMap((result) => result.status === "rejected"
        ? [result.reason?.cause?.code ?? result.reason?.code ?? String(result.reason)]
        : []);
      expect(failures).toEqual([]);
      expect(await service.getById(first.id)).toMatchObject({ parentId: second.id });
      expect(await service.getById(second.id)).toMatchObject({ parentId: first.id });
    } finally {
      release();
      await Promise.allSettled([gate, ...(edits ? [edits] : [])]);
      await db.execute(sql`drop trigger goal_parent_test_gate on goals`);
      await db.execute(sql`drop function goal_parent_test_gate()`);
    }
  });

  it("resolves the default company goal in one statement with active-root precedence", async () => {
    const companyId = await company();
    const service = goalService(db);
    const meteredDb = createDb(database!.connectionString, { maxConnections: 2 });
    const meter = meterDatabaseStatements(meteredDb, database!.connectionString);

    try {
      const teamGoal = await service.create(companyId, { title: "Team goal", level: "team", status: "active" });

      const beforeEmpty = meter.read();
      expect(await getDefaultCompanyGoal(meteredDb, companyId)).toBeNull();
      const afterEmpty = meter.read();
      expect(afterEmpty.statements - beforeEmpty.statements).toBe(1);
      expect(afterEmpty.waits - beforeEmpty.waits).toBe(1);

      const childCompanyOlder = await service.create(companyId, {
        title: "Child company older",
        level: "company",
        status: "active",
        parentId: teamGoal.id,
      });
      await service.create(companyId, {
        title: "Child company newer",
        level: "company",
        status: "active",
        parentId: teamGoal.id,
      });
      expect((await getDefaultCompanyGoal(meteredDb, companyId))?.id).toBe(childCompanyOlder.id);

      const plannedRootOlder = await service.create(companyId, {
        title: "Planned root older",
        level: "company",
        status: "planned",
      });
      await service.create(companyId, {
        title: "Planned root newer",
        level: "company",
        status: "planned",
      });
      expect((await getDefaultCompanyGoal(meteredDb, companyId))?.id).toBe(plannedRootOlder.id);

      const activeRootOlder = await service.create(companyId, {
        title: "Active root older",
        level: "company",
        status: "active",
      });
      await service.create(companyId, {
        title: "Active root newer",
        level: "company",
        status: "active",
      });
      const beforeHit = meter.read();
      expect((await getDefaultCompanyGoal(meteredDb, companyId))?.id).toBe(activeRootOlder.id);
      const afterHit = meter.read();
      expect(afterHit.statements - beforeHit.statements).toBe(1);
      expect(afterHit.waits - beforeHit.waits).toBe(1);
    } finally {
      meter.uninstall();
      await meteredDb.$client.end({ timeout: 1 });
    }
  });
});
